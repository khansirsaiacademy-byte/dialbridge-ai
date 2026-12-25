package cloud.khansirai.dialbridge;

import android.app.Activity;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.telephony.PhoneStateListener;
import android.telephony.SmsManager;
import android.telephony.TelephonyManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * Khan Sir AI Bridge service: long-polls the Khan Sir AI Bridge server for jobs
 * (CALL / END_CALL / SEND_SMS), executes them with this phone's SIM and
 * reports results + call-state events back. Polling keeps it NAT-friendly:
 * the phone only needs outgoing internet, no port forwarding.
 */
public class AgentService extends Service {

    public static final String PREFS = "dialbridge_agent";
    private static final String CHANNEL = "dialbridge_agent_channel";
    private static final String ACTION_SMS_SENT = "cloud.khansirai.dialbridge.SMS_SENT";
    private static final int NOTIF_ID = 43;
    private static final long POLL_MS = 4000;

    private HandlerThread thread;
    private Handler handler;
    private volatile boolean loopPosted = false;
    private volatile long callStartMs = 0;
    private volatile boolean wasOffhook = false;
    private volatile int currentCallId = 0;
    private volatile int currentJobId = 0;

    private final BroadcastReceiver sentReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context ctx, Intent intent) {
            int jobId = intent.getIntExtra("jobId", 0);
            boolean ok = getResultCode() == Activity.RESULT_OK;
            log(ctx, ok ? "SMS server ko confirm: bhej diya gaya" : "SMS FAIL code=" + getResultCode());
            reportResult(ctx, jobId, ok, ok ? "sent" : "sms failed code=" + getResultCode(), 0, 0, null);
        }
    };

    private final PhoneStateListener phoneListener = new PhoneStateListener() {
        @Override
        public void onCallStateChanged(int state, String phoneNumber) {
            Context ctx = AgentService.this;
            if (state == TelephonyManager.CALL_STATE_OFFHOOK) {
                wasOffhook = true;
                if (callStartMs == 0) callStartMs = System.currentTimeMillis();
                log(ctx, "Call chal rahi hai (offhook)");
                if (currentCallId > 0) reportResult(ctx, currentJobId, true, "active", currentCallId, 0, "active");
            } else if (state == TelephonyManager.CALL_STATE_IDLE && wasOffhook) {
                long dur = callStartMs > 0 ? (System.currentTimeMillis() - callStartMs) / 1000 : 0;
                log(ctx, "Call khatam, duration=" + dur + "s");
                if (currentCallId > 0) reportResult(ctx, currentJobId, true, "completed", currentCallId, dur, "completed");
                wasOffhook = false; callStartMs = 0; currentCallId = 0; currentJobId = 0;
            }
        }
    };

    public static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    public static void log(Context c, String msg) {
        SharedPreferences p = prefs(c);
        String time = new SimpleDateFormat("HH:mm:ss", Locale.US).format(new Date());
        String old = p.getString("log", "");
        String next = time + "  " + msg + "\n" + old;
        if (next.length() > 6000) next = next.substring(0, 6000);
        p.edit().putString("log", next).apply();
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannel();
        Notification n = new Notification.Builder(this, CHANNEL)
                .setContentTitle("Khan Sir AI Bridge chal raha hai")
                .setContentText("SIM calls/SMS ke liye taiyar — app band mat karo")
                .setSmallIcon(android.R.drawable.stat_sys_phone_call)
                .setOngoing(true)
                .build();
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(NOTIF_ID, n);
            }
        } catch (Exception e) {
            startForeground(NOTIF_ID, n);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        prefs(this).edit().putBoolean("running", true).apply();
        try {
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) {
                registerReceiver(sentReceiver, new IntentFilter(ACTION_SMS_SENT), android.content.Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(sentReceiver, new IntentFilter(ACTION_SMS_SENT));
            }
        } catch (Exception ignored) {}
        try {
            TelephonyManager tm = (TelephonyManager) getSystemService(TELEPHONY_SERVICE);
            if (tm != null) tm.listen(phoneListener, PhoneStateListener.LISTEN_CALL_STATE);
        } catch (Exception e) { log(this, "Phone listener register nahi hua: " + e.getMessage()); }

        if (thread == null) {
            thread = new HandlerThread("dialbridge-poll");
            thread.start();
            handler = new Handler(thread.getLooper());
        }
        if (!loopPosted) {
            loopPosted = true;
            handler.post(pollLoop);
        }
        log(this, "Agent service shuru");
        return START_STICKY;
    }

    private final Runnable pollLoop = new Runnable() {
        @Override
        public void run() {
            try { pollOnce(); } catch (Exception e) { log(AgentService.this, "Poll error: " + e.getMessage()); }
            if (handler != null) handler.postDelayed(this, POLL_MS);
        }
    };

    private void pollOnce() throws Exception {
        SharedPreferences p = prefs(this);
        if (!p.getBoolean("enabled", false)) return;
        String base = trimSlash(p.getString("serverUrl", ""));
        String room = p.getString("roomId", "");
        String token = p.getString("deviceToken", "");
        if (base.isEmpty() || room.isEmpty() || token.isEmpty()) return;

        JSONObject resp = httpGet(base + "/api/device/jobs?roomId=" + room + "&token=" + token, room, token);
        if (resp == null) return;
        JSONArray jobs = resp.optJSONArray("jobs");
        if (jobs == null) return;
        for (int i = 0; i < jobs.length(); i++) {
            JSONObject job = jobs.optJSONObject(i);
            if (job == null) continue;
            executeJob(job, base, room, token);
        }
    }

    private void executeJob(JSONObject job, String base, String room, String token) {
        String type = job.optString("type");
        int jobId = job.optInt("id");
        JSONObject payload = job.optJSONObject("payload");
        if (payload == null) payload = new JSONObject();
        try {
            if ("CALL".equals(type)) {
                String number = payload.optString("number");
                int callId = payload.optInt("callId");
                if (checkSelfPermission(android.Manifest.permission.CALL_PHONE) != PackageManager.PERMISSION_GRANTED) {
                    reportResult(this, jobId, false, "CALL_PHONE permission nahi mili", callId, 0, "failed");
                    return;
                }
                currentCallId = callId; currentJobId = jobId; callStartMs = System.currentTimeMillis(); wasOffhook = false;
                prefs(this).edit().putInt("currentCallId", callId).putInt("currentJobId", jobId)
                        .putLong("callStartMs", callStartMs).apply();
                String dialResult = placeCallViaTelecom(number, payload.optInt("simSlot", 1));
                log(this, "CALL " + number + ": " + dialResult);
                if (dialResult.startsWith("OK")) {
                    reportResult(this, jobId, true, dialResult, callId, 0, "calling");
                } else {
                    reportResult(this, jobId, false, dialResult, callId, 0, "failed");
                }
            } else if ("END_CALL".equals(type)) {
                boolean ok = false; String detail = "";
                try {
                    TelecomManager tm = (TelecomManager) getSystemService(TELECOM_SERVICE);
                    ok = tm != null && tm.endCall();
                    detail = ok ? "call end ki gayi" : "endCall false (default phone app banao)";
                } catch (Exception e) { detail = String.valueOf(e.getMessage()); }
                log(this, "END_CALL: " + detail);
                reportResult(this, jobId, ok, detail, 0, 0, null);
            } else if ("SEND_SMS".equals(type)) {
                String number = payload.optString("number");
                String message = payload.optString("message");
                if (checkSelfPermission(android.Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) {
                    reportResult(this, jobId, false, "SEND_SMS permission nahi mili", 0, 0, null);
                    return;
                }
                SmsManager sm = SmsManager.getDefault();
                Intent sent = new Intent(ACTION_SMS_SENT);
                sent.putExtra("jobId", jobId);
                sent.setPackage(getPackageName());
                PendingIntent pi = PendingIntent.getBroadcast(this, jobId, sent,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                sm.sendTextMessage(number, null, message, pi, null);
                log(this, "SMS bheja ja raha hai: " + number);
            }
        } catch (Exception e) {
            log(this, type + " fail: " + e.getMessage());
            reportResult(this, jobId, false, String.valueOf(e.getMessage()), payload.optInt("callId"), 0, "failed");
        }
    }

    /**
     * Places the call through TelecomManager (works from a background service,
     * unlike starting the dialer Activity which Android 10+/ColorOS blocks).
     * Requires Khan Sir AI Bridge to be the default phone app for full reliability.
     * Falls back to an ACTION_CALL intent if TelecomManager rejects the call.
     */
    private String placeCallViaTelecom(String number, int simSlot) {
        Uri uri = Uri.parse("tel:" + Uri.encode(number));
        try {
            TelecomManager tm = (TelecomManager) getSystemService(TELECOM_SERVICE);
            if (tm == null) return "FAIL TelecomManager nahi mila";
            Bundle extras = new Bundle();
            try {
                java.util.List<PhoneAccountHandle> accounts = tm.getCallCapablePhoneAccounts();
                if (accounts != null && accounts.size() >= simSlot && simSlot >= 1) {
                    extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, accounts.get(simSlot - 1));
                }
            } catch (Exception ignored) {}
            tm.placeCall(uri, extras);
            return "OK TelecomManager.placeCall se call lagi (SIM " + simSlot + ")";
        } catch (SecurityException se) {
            log(this, "placeCall SecurityException (Khan Sir AI Bridge ko Default Phone App banao): " + se.getMessage());
        } catch (Exception e) {
            log(this, "placeCall fail: " + e.getMessage());
        }
        // Fallback: dialer intent (works when app is in foreground / default dialer).
        try {
            Intent intent = new Intent(Intent.ACTION_CALL);
            intent.setData(uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            return "OK ACTION_CALL intent fallback se call lagi";
        } catch (Exception e) {
            return "FAIL call nahi lagi: " + e.getMessage() + " | Khan Sir AI Bridge ko Default Phone App banao";
        }
    }

    public static void reportResult(Context ctx, int jobId, boolean ok, String detail, int callId, long durationSec, String status) {
        try {
            SharedPreferences p = prefs(ctx);
            String base = trimSlash(p.getString("serverUrl", ""));
            String room = p.getString("roomId", "");
            String token = p.getString("deviceToken", "");
            JSONObject body = new JSONObject();
            body.put("jobId", jobId); body.put("ok", ok); body.put("detail", detail == null ? "" : detail);
            if (callId > 0) body.put("callId", callId);
            if (durationSec > 0) body.put("durationSec", durationSec);
            if (status != null) body.put("status", status);
            httpPost(base + "/api/device/result", room, token, body);
        } catch (Exception e) { log(ctx, "Result bhejne me fail: " + e.getMessage()); }
    }

    public static void reportEvent(Context ctx, JSONObject event) {
        try {
            SharedPreferences p = prefs(ctx);
            String base = trimSlash(p.getString("serverUrl", ""));
            httpPost(base + "/api/device/event", p.getString("roomId", ""), p.getString("deviceToken", ""), event);
        } catch (Exception ignored) {}
    }

    static JSONObject httpGet(String url, String room, String token) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestProperty("x-room-id", room);
        c.setRequestProperty("x-device-token", token);
        c.setConnectTimeout(10000); c.setReadTimeout(15000);
        if (c.getResponseCode() != 200) { c.disconnect(); return null; }
        return readJson(c);
    }

    static JSONObject httpPost(String url, String room, String token, JSONObject body) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod("POST");
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json");
        c.setRequestProperty("x-room-id", room);
        c.setRequestProperty("x-device-token", token);
        c.setConnectTimeout(10000); c.setReadTimeout(15000);
        try (OutputStream os = c.getOutputStream()) { os.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
        if (c.getResponseCode() != 200) { c.disconnect(); return null; }
        return readJson(c);
    }

    private static JSONObject readJson(HttpURLConnection c) throws Exception {
        BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8));
        StringBuilder sb = new StringBuilder(); String line;
        while ((line = r.readLine()) != null) sb.append(line);
        r.close(); c.disconnect();
        return new JSONObject(sb.toString());
    }

    static String trimSlash(String s) {
        if (s == null) return "";
        s = s.trim();
        while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
        return s;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Khan Sir AI Bridge", NotificationManager.IMPORTANCE_LOW);
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    @Override
    public void onDestroy() {
        prefs(this).edit().putBoolean("running", false).apply();
        if (handler != null) handler.removeCallbacks(pollLoop);
        try { unregisterReceiver(sentReceiver); } catch (Exception ignored) {}
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
