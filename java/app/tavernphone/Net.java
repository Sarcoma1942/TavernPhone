package app.tavernphone;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.ConnectException;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;

/** One plain web request. Has no Android code, so it can be tested on a PC. */
final class Net {
    static final class Answer {
        int status;
        byte[] body = new byte[0];
        String error;
    }

    private Net() { }

    static Answer send(String method, String address, String type, byte[] body) {
        Answer answer = new Answer();
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(address).openConnection();
            c.setConnectTimeout(8000);
            c.setReadTimeout(120000);
            c.setRequestMethod(method);
            if (body != null && body.length > 0) {
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", type);
                c.setFixedLengthStreamingMode(body.length);
                OutputStream out = c.getOutputStream();
                out.write(body);
                out.close();
            }
            answer.status = c.getResponseCode();
            InputStream in = answer.status >= 400 ? c.getErrorStream() : c.getInputStream();
            if (in != null) {
                ByteArrayOutputStream all = new ByteArrayOutputStream();
                byte[] part = new byte[16384];
                int n;
                while ((n = in.read(part)) > 0) all.write(part, 0, n);
                in.close();   // keeps the connection open for the next request
                answer.body = all.toByteArray();
            }
        } catch (UnknownHostException e) {
            answer.error = "address not found. Is Tailscale on?";
        } catch (SocketTimeoutException e) {
            answer.error = "no answer. Is it running, and is Tailscale on?";
        } catch (ConnectException e) {
            answer.error = "nothing is running at that address.";
        } catch (IOException | RuntimeException e) {
            answer.error = e.getMessage() == null ? e.toString() : e.getMessage();
        }
        if (answer.error != null && c != null) c.disconnect();
        return answer;
    }
}
