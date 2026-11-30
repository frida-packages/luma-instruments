package re.frida.tlstarget;

import android.app.Activity;
import android.net.Uri;
import android.net.http.HttpEngine;
import android.net.http.HttpException;
import android.net.http.SslError;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.view.WindowManager;
import android.webkit.SslErrorHandler;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.ByteBuffer;
import java.security.GeneralSecurityException;
import java.security.cert.X509Certificate;
import java.util.concurrent.Executors;

import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

import org.chromium.net.CronetEngine;
import org.chromium.net.CronetException;
import org.chromium.net.UrlRequest;
import org.chromium.net.UrlResponseInfo;
import org.chromium.net.impl.NativeCronetProvider;

public class MainActivity extends Activity {
    private static final String TAG = "TlsTarget";
    private static final int QUIC_PORT = 443;

    private final Handler mainThread = new Handler(Looper.getMainLooper());
    private final X509TrustManager trustAll = new TrustAll();
    private final byte[] requestBody = requestBody();
    private OkHttpClient okHttp;
    private String url;
    private long interval;
    private int round;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        String mode = extra("mode", "urlconnection");
        url = extra("url", "https://localhost:47443/payload/3000");
        interval = getIntent().getLongExtra("interval", 2000);
        Log.i(TAG, "mode " + mode + " url " + url);
        switch (mode) {
            case "urlconnection":
                repeatInBackground(this::fetchWithUrlConnection);
                break;
            case "okhttp":
                repeatInBackground(this::fetchWithOkHttp);
                break;
            case "webview":
                mainThread.postDelayed(this::showWebView, getIntent().getLongExtra("delay", 0));
                break;
            case "cronet":
                fetchWithCronet(startCronet());
                break;
            case "httpengine":
                fetchWithHttpEngine(startHttpEngine());
                break;
        }
    }

    private String extra(String name, String fallback) {
        String value = getIntent().getStringExtra(name);
        return (value != null) ? value : fallback;
    }

    private interface Round {
        void run() throws Exception;
    }

    private void repeatInBackground(Round fetch) {
        Executors.newSingleThreadExecutor().execute(() -> {
            while (true) {
                round++;
                try {
                    fetch.run();
                } catch (Exception e) {
                    Log.e(TAG, "round " + round + " failed: " + e);
                }
                SystemClock.sleep(interval);
            }
        });
    }

    private void fetchWithUrlConnection() throws Exception {
        HttpsURLConnection get = openTrusting(url);
        Log.i(TAG, "urlconnection GET " + get.getResponseCode() + " " + readAll(get.getInputStream()).length);

        HttpsURLConnection post = openTrusting(digestUrl());
        post.setDoOutput(true);
        post.setFixedLengthStreamingMode(requestBody.length);
        try (OutputStream out = post.getOutputStream()) {
            out.write(requestBody);
        }
        Log.i(TAG, "urlconnection POST " + post.getResponseCode() + " " + new String(readAll(post.getInputStream())));
    }

    private void fetchWithOkHttp() throws Exception {
        if (okHttp == null) {
            okHttp = new OkHttpClient.Builder()
                    .sslSocketFactory(trustingSocketFactory(), trustAll)
                    .hostnameVerifier((host, session) -> true)
                    .build();
        }
        try (Response get = okHttp.newCall(new Request.Builder().url(url).build()).execute()) {
            Log.i(TAG, "okhttp GET " + get.protocol() + " " + get.code() + " " + get.body().bytes().length);
        }
        RequestBody body = RequestBody.create(requestBody, MediaType.get("application/octet-stream"));
        try (Response post = okHttp.newCall(new Request.Builder().url(digestUrl()).post(body).build()).execute()) {
            Log.i(TAG, "okhttp POST " + post.protocol() + " " + post.code() + " " + post.body().string());
        }
    }

    private void showWebView() {
        WebView view = new WebView(this);
        view.getSettings().setJavaScriptEnabled(true);
        view.setWebViewClient(new WebViewClient() {
            @Override
            public void onReceivedSslError(WebView v, SslErrorHandler handler, SslError error) {
                handler.proceed();
            }

            @Override
            public void onPageFinished(WebView v, String loaded) {
                Log.i(TAG, "webview loaded " + loaded + " round " + (++round));
                mainThread.postDelayed(v::reload, interval);
            }
        });
        setContentView(view);
        view.loadUrl(url);
    }

    private CronetEngine startCronet() {
        return new NativeCronetProvider(this).createBuilder()
                .enableHttp2(true)
                .enableQuic(getIntent().getBooleanExtra("quic", false))
                .addQuicHint(Uri.parse(url).getHost(), QUIC_PORT, QUIC_PORT)
                .build();
    }

    private void fetchWithCronet(CronetEngine engine) {
        round++;
        engine.newUrlRequestBuilder(url, new UrlRequest.Callback() {
            private int received;

            @Override
            public void onRedirectReceived(UrlRequest request, UrlResponseInfo info, String location) {
                request.followRedirect();
            }

            @Override
            public void onResponseStarted(UrlRequest request, UrlResponseInfo info) {
                request.read(ByteBuffer.allocateDirect(65536));
            }

            @Override
            public void onReadCompleted(UrlRequest request, UrlResponseInfo info, ByteBuffer buffer) {
                received += buffer.position();
                buffer.clear();
                request.read(buffer);
            }

            @Override
            public void onSucceeded(UrlRequest request, UrlResponseInfo info) {
                Log.i(TAG, "cronet " + info.getNegotiatedProtocol() + " " + info.getHttpStatusCode() + " " + received + " round " + round);
                mainThread.postDelayed(() -> fetchWithCronet(engine), interval);
            }

            @Override
            public void onFailed(UrlRequest request, UrlResponseInfo info, CronetException e) {
                Log.e(TAG, "cronet round " + round + " failed: " + e);
                mainThread.postDelayed(() -> fetchWithCronet(engine), interval);
            }
        }, Executors.newSingleThreadExecutor()).build().start();
    }

    private HttpEngine startHttpEngine() {
        return new HttpEngine.Builder(this)
                .setEnableHttp2(true)
                .setEnableQuic(getIntent().getBooleanExtra("quic", false))
                .addQuicHint(Uri.parse(url).getHost(), QUIC_PORT, QUIC_PORT)
                .build();
    }

    private void fetchWithHttpEngine(HttpEngine engine) {
        round++;
        engine.newUrlRequestBuilder(url, Executors.newSingleThreadExecutor(), new android.net.http.UrlRequest.Callback() {
            private int received;

            @Override
            public void onRedirectReceived(android.net.http.UrlRequest request, android.net.http.UrlResponseInfo info, String location) {
                request.followRedirect();
            }

            @Override
            public void onResponseStarted(android.net.http.UrlRequest request, android.net.http.UrlResponseInfo info) {
                request.read(ByteBuffer.allocateDirect(65536));
            }

            @Override
            public void onReadCompleted(android.net.http.UrlRequest request, android.net.http.UrlResponseInfo info, ByteBuffer buffer) {
                received += buffer.position();
                buffer.clear();
                request.read(buffer);
            }

            @Override
            public void onSucceeded(android.net.http.UrlRequest request, android.net.http.UrlResponseInfo info) {
                Log.i(TAG, "httpengine " + info.getNegotiatedProtocol() + " " + info.getHttpStatusCode() + " " + received + " round " + round);
                mainThread.postDelayed(() -> fetchWithHttpEngine(engine), interval);
            }

            @Override
            public void onFailed(android.net.http.UrlRequest request, android.net.http.UrlResponseInfo info, HttpException e) {
                Log.e(TAG, "httpengine round " + round + " failed: " + e);
                mainThread.postDelayed(() -> fetchWithHttpEngine(engine), interval);
            }

            @Override
            public void onCanceled(android.net.http.UrlRequest request, android.net.http.UrlResponseInfo info) {
            }
        }).build().start();
    }

    private HttpsURLConnection openTrusting(String address) throws IOException, GeneralSecurityException {
        HttpsURLConnection connection = (HttpsURLConnection) new URL(address).openConnection();
        connection.setSSLSocketFactory(trustingSocketFactory());
        connection.setHostnameVerifier((host, session) -> true);
        return connection;
    }

    private SSLSocketFactory trustingSocketFactory() throws GeneralSecurityException {
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, new TrustManager[] { trustAll }, null);
        return context.getSocketFactory();
    }

    private static byte[] readAll(InputStream in) throws IOException {
        try (InputStream source = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int n;
            while ((n = source.read(buffer)) != -1) {
                out.write(buffer, 0, n);
            }
            return out.toByteArray();
        }
    }

    private String digestUrl() {
        return Uri.parse(url).buildUpon().path("/digest").build().toString();
    }

    private static byte[] requestBody() {
        byte[] body = new byte[5000];
        for (int i = 0; i != body.length; i++) {
            body[i] = (byte) (i % 251);
        }
        return body;
    }

    private static class TrustAll implements X509TrustManager {
        @Override
        public void checkClientTrusted(X509Certificate[] chain, String authType) {
        }

        @Override
        public void checkServerTrusted(X509Certificate[] chain, String authType) {
        }

        @Override
        public X509Certificate[] getAcceptedIssuers() {
            return new X509Certificate[0];
        }
    }
}
