package cloud.khansirai.dialbridge;

import android.Manifest;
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
import android.graphics.BitmapFactory;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.telecom.PhoneAccountHandle;
import android.telecom.TelecomManager;
import android.telephony.PhoneStateListener;
import android.telephony.SmsManager;
import android.telephony.SubscriptionInfo;
import android.telephony.SubscriptionManager;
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
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;

/**
 * Khan Sir's AI Academy Bridge service: long-polls the Khan Sir's AI Academy Bridge server for jobs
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
    private static final long STATUS_EVERY_MS = 15000;

    private HandlerThread thread;
    private Handler handler;
    private volatile boolean loopPosted = false;
    private volatile long callStartMs = 0;
    private volatile boolean wasOffhook = false;
    private volatile int currentCallId = 0;
    private volatile int currentJobId = 0;
    private volatile long lastStatusAt = 0;
    private volatile boolean speakerFallbackRunning = false;
    private static final long SPEAKER_RETRY_MS = 1500;

    /** Keeps loudspeaker on for AI calls when InCallService (default dialer) is not active. */
    private final Runnable speakerFallbackLoop = new Runnable() {
        @Override public void run() {
            if (!speakerFallbackRunning) return;
            SharedPreferences p = prefs(AgentService.this);
            if (!p.getBoolean("currentAiMode", false) || !shouldForceSpeakerFallback()) {
                speakerFallbackRunning = false;
                return;
            }
            forceSpeakerOn();
            if (handler != null && speakerFallbackRunning) handler.postDelayed(this, SPEAKER_RETRY_MS);
        }
    };

    private boolean shouldForceSpeakerFallback() {
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                android.app.role.RoleManager rm = (android.app.role.RoleManager) getSystemService(ROLE_SERVICE);
                if (rm != null && rm.isRoleHeld(android.app.role.RoleManager.ROLE_DIALER)) return false;
            }
            String r = prefs(this).getString("currentAudioRoute", "Phone Speaker").toLowerCase(Locale.US);
            return !(r.contains("usb") || r.contains("3.5") || r.contains("wired") || r.contains("bluetooth"));
        } catch (Exception e) {
            return true;
        }
    }

    private void forceSpeakerOn() {
        try {
            AudioManager am = (AudioManager) getSystemService(AUDIO_SERVICE);
            if (am == null) return;
            boolean changed = false;
            if (Build.VERSION.SDK_INT >= 31) {
                AudioDeviceInfo speaker = null;
                for (AudioDeviceInfo d : am.getAvailableCommunicationDevices()) {
                    if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) { speaker = d; break; }
                }
                if (speaker != null && !speaker.equals(am.getCommunicationDevice())) {
                    changed |= am.setCommunicationDevice(speaker);
                }
            }
            if (!am.isSpeakerphoneOn()) {
                am.setSpeakerphoneOn(true);
                changed = true;
            }
            if (changed) log(this, "Speaker fallback ON (AudioManager)");
        } catch (Exception e) {
            log(this, "Speaker fallback error: " + e.getMessage());
        }
    }

    private void startSpeakerFallback() {
        if (!shouldForceSpeakerFallback()) return;
        if (handler == null) return;
        if (speakerFallbackRunning) return;
        speakerFallbackRunning = true;
        handler.removeCallbacks(speakerFallbackLoop);
        handler.post(speakerFallbackLoop);
        log(this, "Speaker fallback start (AI call, default dialer role off)");
    }

    private void stopSpeakerFallback() {
        speakerFallbackRunning = false;
        if (handler != null) handler.removeCallbacks(speakerFallbackLoop);
    }

    private final BroadcastReceiver sentReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context ctx, Intent intent) {
            int jobId = intent.getIntExtra("jobId", 0);
            boolean ok = getResultCode() == Activity.RESULT_OK;
            log(ctx, ok ? "SMS server ko confirm: bhej diya gaya" : "SMS FAIL code=" + getResultCode());
            reportResult(ctx, jobId, ok, ok ? "sent" : "sms failed code=" + getResultCode(), 0, 0, null);
        }
    };

    /** One PhoneStateListener registration bound to its own TelephonyManager, so SIM 2 calls report too. */
    private static final class SubListener {
        final TelephonyManager tm;
        final PhoneStateListener listener;
        SubListener(TelephonyManager tm, PhoneStateListener listener) { this.tm = tm; this.listener = listener; }
    }

    private final List<SubListener> phoneListeners = new ArrayList<>();
    private volatile int appliedCallState = -1;

    private PhoneStateListener buildPhoneListener() {
        if (Build.VERSION.SDK_INT >= 31) {
            return new PhoneStateListener(getMainExecutor()) {
                @Override public void onCallStateChanged(int state, String phoneNumber) {
                    refreshObservedCallState();
                }
            };
        }
        return new PhoneStateListener() {
            @Override public void onCallStateChanged(int state, String phoneNumber) {
                refreshObservedCallState();
            }
        };
    }

    private void registerPhoneListeners() {
        unregisterPhoneListeners();
        TelephonyManager tm = (TelephonyManager) getSystemService(TELEPHONY_SERVICE);
        if (tm == null) return;
        try {
            List<Integer> subIds = new ArrayList<>();
            try {
                SubscriptionManager sm = (SubscriptionManager) getSystemService(TELEPHONY_SUBSCRIPTION_SERVICE);
                List<SubscriptionInfo> subs = sm == null ? null : sm.getActiveSubscriptionInfoList();
                if (subs != null) for (SubscriptionInfo si : subs) subIds.add(si.getSubscriptionId());
            } catch (Exception e) { log(this, "Subscription list fail: " + e.getMessage()); }
            // Default TelephonyManager listener (SIM 1 / active default data sub)
            try {
                PhoneStateListener def = buildPhoneListener();
                tm.listen(def, PhoneStateListener.LISTEN_CALL_STATE);
                phoneListeners.add(new SubListener(tm, def));
            } catch (Exception e) { log(this, "Default phone listener fail: " + e.getMessage()); }
            // One listener per active subscription so SIM 2 calls are observed as well.
            for (int subId : subIds) {
                try {
                    TelephonyManager subTm = tm.createForSubscriptionId(subId);
                    if (subTm == null) continue;
                    PhoneStateListener l = buildPhoneListener();
                    subTm.listen(l, PhoneStateListener.LISTEN_CALL_STATE);
                    phoneListeners.add(new SubListener(subTm, l));
                } catch (Exception e) { log(this, "SIM sub " + subId + " listener fail: " + e.getMessage()); }
            }
            log(this, "Phone state listeners registered: " + phoneListeners.size() + " (SIMs=" + subIds.size() + ")");
        } catch (Exception e) {
            log(this, "Phone listener register nahi hua: " + e.getMessage());
        }
    }

    private void unregisterPhoneListeners() {
        for (SubListener sl : phoneListeners) {
            try { sl.tm.listen(sl.listener, PhoneStateListener.LISTEN_NONE); } catch (Exception ignored) {}
        }
        phoneListeners.clear();
    }

    /** Combined call state across the default TelephonyManager and every active subscription. */
    private int combinedCallState() {
        TelephonyManager tm = (TelephonyManager) getSystemService(TELEPHONY_SERVICE);
        if (tm == null) return -1;
        if (checkSelfPermission(Manifest.permission.READ_PHONE_STATE) != PackageManager.PERMISSION_GRANTED) return -1;
        int state = TelephonyManager.CALL_STATE_IDLE;
        boolean any = false;
        try { state = Math.max(state, tm.getCallState()); any = true; } catch (Exception ignored) {}
        try {
            SubscriptionManager sm = (SubscriptionManager) getSystemService(TELEPHONY_SUBSCRIPTION_SERVICE);
            List<SubscriptionInfo> subs = sm == null ? null : sm.getActiveSubscriptionInfoList();
            if (subs != null) {
                for (SubscriptionInfo si : subs) {
                    try {
                        TelephonyManager subTm = tm.createForSubscriptionId(si.getSubscriptionId());
                        if (subTm != null) { state = Math.max(state, subTm.getCallState()); any = true; }
                    } catch (Exception ignored) {}
                }
            }
        } catch (Exception ignored) {}
        return any ? state : -1;
    }

    /** Called from listeners and every poll tick; dedupes transitions in one place. */
    private synchronized void refreshObservedCallState() {
        int state = combinedCallState();
        if (state < 0) return;
        if (state == appliedCallState) return;
        appliedCallState = state;
        handleObservedState(state);
    }

    private void handleObservedState(int state) {
        if (state == TelephonyManager.CALL_STATE_RINGING) {
            try {
                JSONObject ev = new JSONObject();
                ev.put("type", "CALL_STATE");
                ev.put("state", "ringing");
                ev.put("number", "");
                reportEvent(this, ev);
            } catch (Exception ignored) {}
            log(this, "Incoming call ringing");
        } else if (state == TelephonyManager.CALL_STATE_OFFHOOK) {
            wasOffhook = true;
            if (callStartMs == 0) callStartMs = System.currentTimeMillis();
            log(this, "Call chal rahi hai (offhook)");
            if (currentCallId > 0 && prefs(this).getBoolean("currentAiMode", false)) startSpeakerFallback();
            if (currentCallId > 0) reportResult(this, currentJobId, true, "active", currentCallId, 0, "active");
        } else if (state == TelephonyManager.CALL_STATE_IDLE && wasOffhook) {
            long dur = callStartMs > 0 ? (System.currentTimeMillis() - callStartMs) / 1000 : 0;
            log(this, "Call khatam, duration=" + dur + "s");
            stopSpeakerFallback();
            if (currentCallId > 0) reportResult(this, currentJobId, true, "completed", currentCallId, dur, "completed");
            wasOffhook = false; callStartMs = 0; currentCallId = 0; currentJobId = 0;
            prefs(this).edit().putInt("currentCallId", 0).putInt("currentJobId", 0)
                    .putLong("callStartMs", 0).putBoolean("currentAiMode", false).apply();
        } else if (state == TelephonyManager.CALL_STATE_IDLE) {
            wasOffhook = false;
        }
    }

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
                .setContentTitle("Khan Sir's AI Academy")
                .setContentText("AI Bridge chal raha hai — SIM calls/SMS ready")
                .setLargeIcon(BitmapFactory.decodeResource(getResources(), R.drawable.khansir_logo))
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
        registerPhoneListeners();
        refreshObservedCallState();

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
            try {
                refreshObservedCallState();
                pollOnce();
                refreshObservedCallState();
                long now = System.currentTimeMillis();
                if (now - lastStatusAt >= STATUS_EVERY_MS) {
                    lastStatusAt = now;
                    pushDeviceStatus(AgentService.this);
                }
            } catch (Exception e) { log(AgentService.this, "Poll error: " + e.getMessage()); }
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
                        .putLong("callStartMs", callStartMs)
                        .putBoolean("currentAiMode", payload.optBoolean("aiMode", false))
                        .putString("currentAudioRoute", payload.optString("audioRoute", "Phone Speaker")).apply();
                String dialResult = placeCallViaTelecom(number, payload.optInt("simSlot", 1));
                log(this, "CALL " + number + ": " + dialResult);
                if (dialResult.startsWith("OK")) {
                    if (payload.optBoolean("aiMode", false)) {
                        // Normal dialer active: start speaker fallback now, before OFFHOOK lands.
                        startSpeakerFallback();
                    }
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
                int simSlot = payload.optInt("simSlot", 1);
                if (checkSelfPermission(android.Manifest.permission.SEND_SMS) != PackageManager.PERMISSION_GRANTED) {
                    reportResult(this, jobId, false, "SEND_SMS permission nahi mili", 0, 0, null);
                    return;
                }
                SmsManager sm = smsManagerForSlot(simSlot);
                Intent sent = new Intent(ACTION_SMS_SENT);
                sent.putExtra("jobId", jobId);
                sent.setPackage(getPackageName());
                PendingIntent pi = PendingIntent.getBroadcast(this, jobId, sent,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
                sm.sendTextMessage(number, null, message, pi, null);
                log(this, "SMS bheja ja raha hai (SIM " + simSlot + "): " + number);
            }
        } catch (Exception e) {
            log(this, type + " fail: " + e.getMessage());
            reportResult(this, jobId, false, String.valueOf(e.getMessage()), payload.optInt("callId"), 0, "failed");
        }
    }

    /** Resolve the SmsManager bound to a physical SIM slot (1-based), falling back to default SIM. */
    private SmsManager smsManagerForSlot(int simSlot) {
        try {
            if (Build.VERSION.SDK_INT >= 22) {
                SubscriptionManager subMgr = (SubscriptionManager) getSystemService(TELEPHONY_SUBSCRIPTION_SERVICE);
                if (subMgr != null) {
                    List<SubscriptionInfo> subs = subMgr.getActiveSubscriptionInfoList();
                    if (subs != null && !subs.isEmpty()) {
                        int idx = Math.max(0, Math.min(subs.size() - 1, simSlot - 1));
                        int subId = subs.get(idx).getSubscriptionId();
                        if (Build.VERSION.SDK_INT >= 31) return createSmsManagerForSubscriptionId(subId);
                        return SmsManager.getSmsManagerForSubscriptionId(subId);
                    }
                }
            }
        } catch (Exception e) {
            log(this, "SIM slot resolve fail: " + e.getMessage());
        }
        return SmsManager.getDefault();
    }

    private SmsManager createSmsManagerForSubscriptionId(int subId) {
        try {
            return (SmsManager) SmsManager.class.getMethod("createForSubscriptionId", int.class)
                    .invoke(null, subId);
        } catch (Exception e) {
            return SmsManager.getSmsManagerForSubscriptionId(subId);
        }
    }

    /**
     * Places the call through TelecomManager (works from a background service,
     * unlike starting the dialer Activity which Android 10+/ColorOS blocks).
     * Requires Khan Sir's AI Academy Bridge to be the default phone app for full reliability.
     * Falls back to an ACTION_CALL intent if TelecomManager rejects the call.
     */
    private String placeCallViaTelecom(String number, int simSlot) {
        Uri uri = Uri.parse("tel:" + Uri.encode(number));
        try {
            TelecomManager tm = (TelecomManager) getSystemService(TELECOM_SERVICE);
            if (tm == null) return "FAIL TelecomManager nahi mila";
            Bundle extras = new Bundle();
            try {
                List<PhoneAccountHandle> accounts = tm.getCallCapablePhoneAccounts();
                if (accounts != null && accounts.size() >= simSlot && simSlot >= 1) {
                    extras.putParcelable(TelecomManager.EXTRA_PHONE_ACCOUNT_HANDLE, accounts.get(simSlot - 1));
                }
            } catch (Exception ignored) {}
            tm.placeCall(uri, extras);
            return "OK TelecomManager.placeCall se call lagi (SIM " + simSlot + ")";
        } catch (SecurityException se) {
            log(this, "placeCall SecurityException (Khan Sir's AI Academy ko Default Phone App banao): " + se.getMessage());
        } catch (Exception e) {
            log(this, "placeCall fail: " + e.getMessage());
        }
        try {
            Intent intent = new Intent(Intent.ACTION_CALL);
            intent.setData(uri);
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            return "OK ACTION_CALL intent fallback se call lagi";
        } catch (Exception e) {
            return "FAIL call nahi lagi: " + e.getMessage() + " | Khan Sir's AI Academy ko Default Phone App banao";
        }
    }

    /** Collect phone telemetry (battery, network, SIM count, audio route, dialer role) and report to server. */
    public static void pushDeviceStatus(Context ctx) {
        try {
            JSONObject ev = buildDeviceStatus(ctx);
            reportEvent(ctx, ev);
        } catch (Exception ignored) {}
    }

    public static JSONObject buildDeviceStatus(Context ctx) {
        JSONObject ev = new JSONObject();
        try {
            int battery = -1;
            try {
                BatteryManager bm = (BatteryManager) ctx.getSystemService(Context.BATTERY_SERVICE);
                if (bm != null) battery = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY);
            } catch (Exception ignored) {}
            if (battery < 0) {
                try {
                    IntentFilter f = new IntentFilter(Intent.ACTION_BATTERY_CHANGED);
                    Intent bi = ctx.registerReceiver(null, f);
                    if (bi != null) {
                        int level = bi.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                        int scale = bi.getIntExtra(BatteryManager.EXTRA_SCALE, 100);
                        if (level >= 0 && scale > 0) battery = Math.round(level * 100f / scale);
                    }
                } catch (Exception ignored) {}
            }

            String network = "Offline";
            try {
                ConnectivityManager cm = (ConnectivityManager) ctx.getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm != null) {
                    Network active = cm.getActiveNetwork();
                    NetworkCapabilities caps = active == null ? null : cm.getNetworkCapabilities(active);
                    if (caps != null) {
                        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) network = "Wi-Fi";
                        else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
                            TelephonyManager tm = (TelephonyManager) ctx.getSystemService(Context.TELEPHONY_SERVICE);
                            int type = tm != null ? tm.getDataNetworkType() : TelephonyManager.NETWORK_TYPE_UNKNOWN;
                            network = "Mobile " + networkTypeName(type);
                        } else if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) network = "Ethernet";
                        else network = "Connected";
                    }
                }
            } catch (Exception ignored) {}

            int simCount = 0;
            try {
                if (Build.VERSION.SDK_INT >= 30) {
                    TelephonyManager tm = (TelephonyManager) ctx.getSystemService(Context.TELEPHONY_SERVICE);
                    if (tm != null) simCount = tm.getActiveModemCount();
                }
            } catch (Exception ignored) {}
            if (simCount <= 0) {
                try {
                    SubscriptionManager sm = (SubscriptionManager) ctx.getSystemService(Context.TELEPHONY_SUBSCRIPTION_SERVICE);
                    if (sm != null) {
                        List<SubscriptionInfo> subs = sm.getActiveSubscriptionInfoList();
                        simCount = subs == null ? 0 : subs.size();
                    }
                } catch (Exception ignored) {}
            }

            String headset = "—";
            try {
                AudioManager am = (AudioManager) ctx.getSystemService(Context.AUDIO_SERVICE);
                if (am != null) {
                    AudioDeviceInfo[] outs = am.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
                    boolean wired = false, usb = false, bt = false, speaker = false, earpiece = false;
                    for (AudioDeviceInfo d : outs) {
                        int t = d.getType();
                        if (t == AudioDeviceInfo.TYPE_WIRED_HEADSET || t == AudioDeviceInfo.TYPE_WIRED_HEADPHONES) wired = true;
                        else if (t == AudioDeviceInfo.TYPE_USB_HEADSET || t == AudioDeviceInfo.TYPE_USB_DEVICE) usb = true;
                        else if (t == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP || t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) bt = true;
                        else if (t == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) speaker = true;
                        else if (t == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) earpiece = true;
                    }
                    if (usb) headset = "USB";
                    else if (wired) headset = "Wired 3.5mm";
                    else if (bt) headset = "Bluetooth";
                    else if (speaker) headset = "Speaker";
                    else if (earpiece) headset = "Earpiece";
                }
            } catch (Exception ignored) {}

            boolean dialerRole = false;
            try {
                if (Build.VERSION.SDK_INT >= 29) {
                    android.app.role.RoleManager rm = (android.app.role.RoleManager) ctx.getSystemService(Context.ROLE_SERVICE);
                    if (rm != null) dialerRole = rm.isRoleHeld(android.app.role.RoleManager.ROLE_DIALER);
                }
            } catch (Exception ignored) {}

            ev.put("type", "DEVICE_STATUS");
            ev.put("battery", battery);
            ev.put("network", network);
            ev.put("simCount", simCount);
            ev.put("deviceModel", Build.MANUFACTURER + " " + Build.MODEL);
            ev.put("headset", headset);
            ev.put("dialerRole", dialerRole);

            prefs(ctx).edit()
                    .putInt("lastBattery", battery)
                    .putString("lastNetwork", network)
                    .putInt("lastSimCount", simCount)
                    .putString("lastHeadset", headset)
                    .apply();
        } catch (Exception ignored) {}
        return ev;
    }

    private static String networkTypeName(int type) {
        switch (type) {
            case TelephonyManager.NETWORK_TYPE_NR: return "5G";
            case TelephonyManager.NETWORK_TYPE_LTE: return "4G";
            case TelephonyManager.NETWORK_TYPE_HSPAP:
            case TelephonyManager.NETWORK_TYPE_HSDPA:
            case TelephonyManager.NETWORK_TYPE_HSUPA:
            case TelephonyManager.NETWORK_TYPE_UMTS: return "3G";
            case TelephonyManager.NETWORK_TYPE_EDGE:
            case TelephonyManager.NETWORK_TYPE_GPRS: return "2G";
            default: return "Data";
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
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Khan Sir's AI Academy", NotificationManager.IMPORTANCE_LOW);
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    @Override
    public void onDestroy() {
        prefs(this).edit().putBoolean("running", false).apply();
        stopSpeakerFallback();
        if (handler != null) handler.removeCallbacks(pollLoop);
        unregisterPhoneListeners();
        try { unregisterReceiver(sentReceiver); } catch (Exception ignored) {}
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
