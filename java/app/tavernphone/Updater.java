package app.tavernphone;

import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInstaller;
import android.os.Build;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.OutputStream;

/**
 * Fetches a newer version from this app's GitHub releases and hands it to Android, which asks the user first.
 * Android itself refuses an APK that isn't signed with the same key as this one.
 */
public final class Updater extends BroadcastReceiver {
    static final String REPO = "Sarcoma1942/TavernPhone";

    static void install(Context context, String url) {
        if (!url.toLowerCase(java.util.Locale.ROOT).startsWith(("https://github.com/" + REPO + "/releases/download/").toLowerCase(java.util.Locale.ROOT))) {
            failed("That update isn't from the app's own page, so it was ignored.");
            return;
        }
        Net.Answer apk = Net.send("GET", url, "", null);
        if (apk.error != null || apk.status != 200) {
            failed("The update didn't download. Try again later.");
            return;
        }
        PackageInstaller installer = context.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams wanted = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        wanted.setAppPackageName(context.getPackageName());
        PackageInstaller.Session session = null;
        try {
            int id = installer.createSession(wanted);
            session = installer.openSession(id);
            OutputStream out = session.openWrite("app", 0, apk.body.length);
            out.write(apk.body);
            session.fsync(out);
            out.close();
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 31) flags |= PendingIntent.FLAG_MUTABLE;   // Android adds its answer to it
            session.commit(PendingIntent.getBroadcast(context, id, new Intent(context, Updater.class), flags).getIntentSender());
        } catch (IOException | RuntimeException e) {
            if (session != null) session.abandon();
            failed("Android couldn't take the update: " + e.getMessage());
        } finally {
            if (session != null) session.close();
        }
    }

    @Override
    public void onReceive(Context context, Intent answer) {
        int status = answer.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        MainActivity app = MainActivity.onScreen();
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            Intent question = answer.getParcelableExtra(Intent.EXTRA_INTENT);
            if (app != null && question != null) app.startActivity(question);
        } else if (status == PackageInstaller.STATUS_FAILURE_ABORTED) {
            failed("");
        } else if (status != PackageInstaller.STATUS_SUCCESS) {
            failed("Android didn't install the update: " + answer.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE));
        }
    }

    private static void failed(String why) {
        MainActivity app = MainActivity.onScreen();
        if (app == null) return;
        try {
            app.say(new JSONObject().put("ev", "updatefailed").put("text", why));
        } catch (JSONException e) {
            // nothing more to say
        }
    }
}
