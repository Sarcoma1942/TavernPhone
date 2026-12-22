package app.tavernphone;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.AutomaticGainControl;
import android.media.audiofx.NoiseSuppressor;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

/** Microphone in, voice out, and which speaker or headset they use. */
final class Sound {
    interface Listener {
        void say(JSONObject message);
        /** True while the call is on the earpiece, so the screen can go dark against your ear. */
        void atEar(boolean yes);
    }

    private static final int MIC_RATE = 16000;
    private static final int PLAY_RATE = 24000;
    private static final int BLOCK = PLAY_RATE / 50;   // 20 ms
    private static final int EARPIECE = 1;
    private static final int SPEAKER = 2;

    private static final class Clip {
        int id;
        short[] pcm;
        int at;
        long endFrame;
    }

    private final AudioManager manager;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());

    private volatile Thread micThread;
    private volatile Thread playThread;
    private volatile boolean call;
    private volatile boolean micOn;

    // Guarded by "clips".
    private final ArrayDeque<Clip> clips = new ArrayDeque<>();
    private final ArrayDeque<Clip> ending = new ArrayDeque<>();
    private boolean paused;
    private boolean ducked;

    private int route;
    private volatile AudioDeviceInfo headset;   // the headset the call is on, null for speaker or earpiece
    private int picked;      // chosen by hand during this call, 0 if not
    private AudioFocusRequest focus;
    private AudioDeviceCallback devices;

    Sound(Context context, Listener listener) {
        this.manager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        this.listener = listener;
    }

    private void tell(String event, Object... pairs) {
        JSONObject m = new JSONObject();
        try {
            m.put("ev", event);
            for (int i = 0; i < pairs.length; i += 2) m.put((String) pairs[i], pairs[i + 1]);
        } catch (JSONException e) {
            return;
        }
        listener.say(m);
    }

    // ---- start and stop (main thread) ----------------------------------------

    void start(boolean forCall) {
        stop();
        call = forCall;
        if (forCall) {
            picked = 0;
            takeFocus();
            manager.setMode(AudioManager.MODE_IN_COMMUNICATION);
            watchDevices();
            useBest();
            startPlayer();
        }
        startMic();
    }

    void stop() {
        micOn = false;
        Thread mic = micThread;
        micThread = null;
        finish(mic);
        Thread player = playThread;
        playThread = null;
        flush();
        finish(player);
        if (call) {
            call = false;
            if (devices != null) manager.unregisterAudioDeviceCallback(devices);
            devices = null;
            headset = null;
            if (Build.VERSION.SDK_INT >= 31) {
                manager.clearCommunicationDevice();
            } else {
                manager.stopBluetoothSco();
                manager.setBluetoothScoOn(false);
                manager.setSpeakerphoneOn(false);
            }
            manager.setMode(AudioManager.MODE_NORMAL);
            if (focus != null) manager.abandonAudioFocusRequest(focus);
            focus = null;
            listener.atEar(false);
        }
    }

    private static void finish(Thread t) {
        if (t == null) return;
        try {
            t.join(400);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private void takeFocus() {
        focus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(voice())
                .setOnAudioFocusChangeListener(new AudioManager.OnAudioFocusChangeListener() {
                    @Override
                    public void onAudioFocusChange(int change) {
                        // Usually a real phone call coming in.
                        if (call && (change == AudioManager.AUDIOFOCUS_LOSS
                                || change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)) tell("hangup");
                    }
                }, main)
                .build();
        manager.requestAudioFocus(focus);
    }

    private static AudioAttributes voice() {
        return new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
    }

    // ---- microphone --------------------------------------------------------------

    private void startMic() {
        micOn = true;
        final boolean forCall = call;
        Thread t = new Thread("mic") {
            @Override
            public void run() {
                listen(forCall);
            }
        };
        micThread = t;
        t.start();
    }

    private void listen(boolean forCall) {
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO);
        AudioRecord mic = null;
        AcousticEchoCanceler echo = null;
        NoiseSuppressor noise = null;
        AutomaticGainControl gain = null;
        try {
            int least = AudioRecord.getMinBufferSize(MIC_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            mic = new AudioRecord(
                    forCall ? MediaRecorder.AudioSource.VOICE_COMMUNICATION : MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    MIC_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(least, MIC_RATE / 2));
            if (mic.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("The microphone wouldn't start.");
            if (forCall && AcousticEchoCanceler.isAvailable()) {
                echo = AcousticEchoCanceler.create(mic.getAudioSessionId());
                if (echo != null) echo.setEnabled(true);
            }
            if (forCall && NoiseSuppressor.isAvailable()) {
                noise = NoiseSuppressor.create(mic.getAudioSessionId());
                if (noise != null) noise.setEnabled(true);
            }
            if (forCall && AutomaticGainControl.isAvailable()) {   // it turns distant voices up, so nobody sounds far away
                gain = AutomaticGainControl.create(mic.getAudioSessionId());
                if (gain != null) gain.setEnabled(false);
            }
            mic.startRecording();
            if (mic.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) {
                throw new IllegalStateException("Another app is using the microphone.");
            }
            byte[] block = new byte[MIC_RATE / 25 * 2];   // 40 ms
            String using = null;
            int blocks = 0;
            while (micOn && micThread == Thread.currentThread()) {
                int got = 0;
                while (got < block.length) {
                    int n = mic.read(block, got, block.length - got);
                    if (n < 0) throw new IllegalStateException("The microphone stopped working.");
                    got += n;
                }
                tell("mic", "pcm", Base64.encodeToString(block, Base64.NO_WRAP));
                if (forCall && blocks++ % 25 == 0) using = checkMic(mic, using);
            }
        } catch (SecurityException e) {
            tell("audiofailed", "text", "The app isn't allowed to use the microphone.");
        } catch (RuntimeException e) {
            if (micOn) tell("audiofailed", "text", String.valueOf(e.getMessage()));
        } finally {
            if (echo != null) echo.release();
            if (noise != null) noise.release();
            if (gain != null) gain.release();
            if (mic != null) mic.release();
        }
    }

    /** Keeps the call on the headset's own microphone, and says which one is really in use when that changes. */
    private String checkMic(AudioRecord mic, String before) {
        AudioDeviceInfo wanted = headset;
        AudioDeviceInfo now = mic.getRoutedDevice();
        if (wanted == null) {
            if (mic.getPreferredDevice() != null) mic.setPreferredDevice(null);
        } else if (now == null || now.getType() != wanted.getType()) {
            for (AudioDeviceInfo d : manager.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                if (d.getType() == wanted.getType() && String.valueOf(d.getProductName()).equals(String.valueOf(wanted.getProductName()))) {
                    mic.setPreferredDevice(d);
                    break;
                }
            }
        }
        if (now == null) return before;
        boolean own = !isHeadset(now.getType());
        String name = own ? "phone" : String.valueOf(now.getProductName());
        String state = name + (wanted != null);
        if (!state.equals(before)) tell("micused", "name", name, "phone", own, "headset", wanted != null);
        return state;
    }

    // ---- playback ----------------------------------------------------------------

    void play(int id, String base64) {
        byte[] raw = Base64.decode(base64, Base64.DEFAULT);
        Clip clip = new Clip();
        clip.id = id;
        clip.pcm = new short[raw.length / 2];
        for (int i = 0; i < clip.pcm.length; i++) {
            clip.pcm[i] = (short) ((raw[2 * i] & 0xff) | (raw[2 * i + 1] << 8));
        }
        synchronized (clips) {
            clips.add(clip);
        }
        if (playThread == null || !playThread.isAlive()) startPlayer();
    }

    void pause(boolean yes) {
        synchronized (clips) {
            paused = yes;
        }
    }

    void duck(boolean yes) {
        synchronized (clips) {
            ducked = yes;
        }
    }

    void flush() {
        synchronized (clips) {
            clips.clear();
            ending.clear();
            paused = false;
            ducked = false;
        }
    }

    private void startPlayer() {
        final boolean forCall = call;
        Thread t = new Thread("voice") {
            @Override
            public void run() {
                // Swapping headsets can kill the sound path. Open a new one and carry on.
                for (int tries = 0; tries < 5 && !speak(forCall) && playThread == this; tries++) {
                    if (tries == 4 && forCall) tell("audiofailed", "text", "The speaker stopped working.");
                }
            }
        };
        playThread = t;
        t.start();
    }

    /**
     * Writes 20 ms at a time and writes silence when there is nothing to say, so the sound path
     * (and a Bluetooth headset) stays awake and pausing is instant.
     *
     * @return false if the sound path broke
     */
    private boolean speak(boolean forCall) {
        android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_URGENT_AUDIO);
        AudioTrack track = null;
        try {
            int least = AudioTrack.getMinBufferSize(PLAY_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
            track = new AudioTrack(
                    forCall ? voice() : new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build(),
                    new AudioFormat.Builder().setSampleRate(PLAY_RATE).setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build(),
                    Math.max(least, BLOCK * 2 * 3), AudioTrack.MODE_STREAM, AudioManager.AUDIO_SESSION_ID_GENERATE);
            track.play();
            short[] out = new short[BLOCK];
            long written = 0;
            float gain = 1;
            int idle = 0;
            while (playThread == Thread.currentThread()) {
                int started = 0;
                boolean any = false;
                synchronized (clips) {
                    float goal = paused ? 0 : ducked ? 0.3f : 1;
                    Clip clip = clips.peek();
                    // Once faded out, hold the place until resumed.
                    if (clip != null && !(paused && gain == 0)) {
                        any = true;
                        if (clip.at == 0) started = clip.id;
                        for (int i = 0; i < BLOCK; i++) {
                            float g = gain + (goal - gain) * i / BLOCK;
                            out[i] = clip.at < clip.pcm.length ? (short) (clip.pcm[clip.at++] * g) : 0;
                        }
                        if (clip.at >= clip.pcm.length) {
                            clips.poll();
                            clip.endFrame = written + BLOCK;
                            ending.add(clip);
                        }
                    } else {
                        java.util.Arrays.fill(out, (short) 0);
                    }
                    gain = goal;
                }
                if (started != 0) tell("playstart", "id", started);
                int put = 0;
                while (put < BLOCK) {
                    int n = track.write(out, put, BLOCK - put);
                    if (n <= 0) throw new IllegalStateException("The speaker stopped working.");
                    put += n;
                }
                written += BLOCK;
                long heard = track.getPlaybackHeadPosition() & 0xffffffffL;
                List<Integer> over = new ArrayList<>();
                boolean waiting;
                synchronized (clips) {
                    for (Iterator<Clip> it = ending.iterator(); it.hasNext(); ) {
                        Clip c = it.next();
                        if (heard < c.endFrame) break;
                        over.add(c.id);
                        it.remove();
                    }
                    waiting = !ending.isEmpty();
                }
                for (int id : over) tell("playend", "id", id);
                idle = any || waiting ? 0 : idle + 1;
                if (!forCall && idle > 50) {   // a voice sample has finished
                    synchronized (clips) {
                        if (clips.isEmpty()) {
                            if (playThread == Thread.currentThread()) playThread = null;
                            break;
                        }
                    }
                }
            }
            return true;
        } catch (RuntimeException e) {
            List<Integer> lost = new ArrayList<>();
            synchronized (clips) {
                for (Clip c : ending) lost.add(c.id);
                ending.clear();
            }
            for (int id : lost) tell("playend", "id", id);
            return false;
        } finally {
            if (track != null) track.release();
        }
    }

    // ---- speaker, earpiece or headset ------------------------------------------------

    private void watchDevices() {
        devices = new AudioDeviceCallback() {
            private boolean first = true;

            @Override
            public void onAudioDevicesAdded(AudioDeviceInfo[] added) {
                if (first) {         // Android starts by listing what's already there
                    first = false;
                    return;
                }
                useBest();
            }

            @Override
            public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) {
                useBest();
            }
        };
        manager.registerAudioDeviceCallback(devices, main);
    }

    private static boolean isHeadset(int type) {
        // Bluetooth call audio, LE headset, hearing aid, wired headset, wired headphones, USB headset.
        return type == 7 || type == 26 || type == 23 || type == 3 || type == 4 || type == 22;
    }

    private void useBest() {
        if (!call) return;
        if (Build.VERSION.SDK_INT >= 31) {
            AudioDeviceInfo best = null;
            for (AudioDeviceInfo d : manager.getAvailableCommunicationDevices()) {
                if (d.getId() == picked) {
                    best = d;
                    break;
                }
            }
            if (best != null) {
                setRoute(picked);
                return;
            }
            for (AudioDeviceInfo d : manager.getAvailableCommunicationDevices()) {
                if (isHeadset(d.getType())) {
                    best = d;
                    break;
                }
                if (d.getType() == SPEAKER) best = d;
            }
            if (best != null) setRoute(best.getId());
            else tellRoutes();
        } else {
            setRoute(picked != 0 ? picked : SPEAKER);
        }
    }

    void pickRoute(int id) {
        picked = id;
        setRoute(id);
    }

    private void setRoute(int id) {
        if (!call) return;
        int type = id;
        AudioDeviceInfo chosen = null;
        if (Build.VERSION.SDK_INT >= 31) {
            for (AudioDeviceInfo d : manager.getAvailableCommunicationDevices()) {
                if (d.getId() != id) continue;
                type = d.getType();
                chosen = d;
                if (manager.setCommunicationDevice(d)) route = id;
            }
        } else {
            // Older phones: speaker, or whatever Android would use for a call (headset or earpiece).
            route = id;
            manager.setSpeakerphoneOn(id == SPEAKER);
            if (id != SPEAKER && manager.isBluetoothScoAvailableOffCall()) {
                manager.startBluetoothSco();
                manager.setBluetoothScoOn(true);
            }
        }
        headset = chosen != null && isHeadset(type) ? chosen : null;
        listener.atEar(type == EARPIECE);
        tellRoutes();
    }

    private void tellRoutes() {
        JSONArray all = new JSONArray();
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                for (AudioDeviceInfo d : manager.getAvailableCommunicationDevices()) {
                    String name = d.getType() == SPEAKER ? "Speaker" : d.getType() == EARPIECE ? "Phone"
                            : d.getType() == 3 || d.getType() == 4 || d.getType() == 22 ? "Headset"
                            : String.valueOf(d.getProductName());
                    all.put(new JSONObject().put("id", d.getId()).put("name", name));
                }
            } else {
                all.put(new JSONObject().put("id", SPEAKER).put("name", "Speaker"));
                all.put(new JSONObject().put("id", EARPIECE).put("name", "Phone or headset"));
            }
        } catch (JSONException e) {
            return;
        }
        tell("routes", "routes", all, "current", route);
    }
}
