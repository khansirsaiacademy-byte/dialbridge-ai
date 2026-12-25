package cloud.khansirai.dialbridge;

import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.telecom.Call;
import android.telecom.CallAudioState;
import android.telecom.InCallService;
import android.telecom.VideoProfile;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * InCallService — makes Khan Sir's AI Academy Bridge the default phone app, reports
 * real call state to the server (ringing/active/disconnected + duration),
 * forwards caller keypad presses (DTMF) to the server IVR, and drives the
 * in-call screen (mute / speaker / hold / keypad / end call).
 */
public class DialerService extends InCallService {

    public interface Listener {
        void onCallUiChanged();
    }

    private static volatile DialerService instance;
    private final List<Listener> listeners = new CopyOnWriteArrayList<>();
    private final Handler main = new Handler(Looper.getMainLooper());
    private Call activeCall;
    private String activeNumber = "";
    private boolean incoming = false;
    private String lastDtmf = "";

    private final Call.Callback callback = new Call.Callback() {
        @Override
        public void onStateChanged(Call call, int state) {
            handleState(call, state);
        }

        @Override
        public void onDetailsChanged(Call call, Call.Details details) {
            notifyListeners();
        }
    };

    public static DialerService getInstance() {
        return instance;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
    }

    @Override
    public void onDestroy() {
        instance = null;
        super.onDestroy();
    }

    public void addListener(Listener l) {
        if (l != null && !listeners.contains(l)) listeners.add(l);
    }

    public void removeListener(Listener l) {
        listeners.remove(l);
    }

    private void notifyListeners() {
        main.post(() -> {
            for (Listener l : listeners) {
                try { l.onCallUiChanged(); } catch (Exception ignored) {}
            }
        });
    }

    public Call getActiveCall() {
        return activeCall;
    }

    public String getActiveNumber() {
        return activeNumber;
    }

    public boolean isIncoming() {
        return incoming;
    }

    public boolean isMuted() {
        CallAudioState state = getCallAudioState();
        return state != null && state.isMuted();
    }

    public boolean isSpeakerOn() {
        CallAudioState state = getCallAudioState();
        return state != null && state.getRoute() == CallAudioState.ROUTE_SPEAKER;
    }

    public boolean isHeld() {
        Call c = activeCall;
        if (c == null) return false;
        try {
            return c.getState() == Call.STATE_HOLDING;
        } catch (Exception e) {
            return false;
        }
    }

    public int getCallState() {
        Call c = activeCall;
        if (c == null) return Call.STATE_DISCONNECTED;
        try { return c.getState(); } catch (Exception e) { return Call.STATE_DISCONNECTED; }
    }

    public void toggleMute() {
        setMuted(!isMuted());
    }

    public void toggleSpeaker() {
        CallAudioState state = getCallAudioState();
        if (state == null) return;
        int route = state.getRoute() == CallAudioState.ROUTE_SPEAKER
                ? CallAudioState.ROUTE_EARPIECE : CallAudioState.ROUTE_SPEAKER;
        setAudioRoute(route);
        notifyListeners();
    }

    public void toggleHold() {
        Call c = activeCall;
        if (c == null) return;
        try {
            if (isHeld()) c.unhold();
            else c.hold();
            AgentService.log(this, isHeld() ? "Call hold" : "Call resume");
        } catch (Exception e) {
            AgentService.log(this, "Hold error: " + e.getMessage());
        }
        notifyListeners();
    }

    public void hangup() {
        Call c = activeCall;
        if (c == null) return;
        try {
            if (Build.VERSION.SDK_INT >= 28) c.disconnect();
            else c.disconnect();
        } catch (Exception e) {
            AgentService.log(this, "Disconnect error: " + e.getMessage());
        }
        try {
            android.telecom.TelecomManager tm = (android.telecom.TelecomManager) getSystemService(TELECOM_SERVICE);
            if (tm != null) tm.endCall();
        } catch (Exception ignored) {}
    }

    public void sendDtmf(String digit) {
        Call c = activeCall;
        if (c == null || digit == null || digit.isEmpty()) return;
        char ch = digit.charAt(0);
        try {
            c.playDtmfTone(ch);
            main.postDelayed(() -> { try { c.stopDtmfTone(); } catch (Exception ignored) {} }, 180);
        } catch (Exception e) {
            AgentService.log(this, "DTMF tone error: " + e.getMessage());
        }
        lastDtmf += digit;
        if (lastDtmf.length() > 24) lastDtmf = lastDtmf.substring(lastDtmf.length() - 24);
        reportDtmf(digit);
        notifyListeners();
    }

    public String getLastDtmf() {
        return lastDtmf;
    }

    private void reportDtmf(String digit) {
        try {
            JSONObject ev = new JSONObject();
            ev.put("type", "DTMF");
            ev.put("digit", digit);
            ev.put("number", activeNumber);
            SharedPreferences p = AgentService.prefs(this);
            int callId = p.getInt("currentCallId", 0);
            if (callId > 0) ev.put("callId", callId);
            AgentService.reportEvent(this, ev);
            AgentService.log(this, "DTMF " + digit + " server ko bheja");
        } catch (Exception e) {
            AgentService.log(this, "DTMF report error: " + e.getMessage());
        }
    }

    private void reportCallState(String state, long durationSec) {
        try {
            JSONObject ev = new JSONObject();
            ev.put("type", "CALL_STATE");
            ev.put("state", state);
            ev.put("number", activeNumber);
            SharedPreferences p = AgentService.prefs(this);
            int callId = p.getInt("currentCallId", 0);
            if (callId > 0) ev.put("callId", callId);
            if (durationSec > 0) ev.put("durationSec", durationSec);
            AgentService.reportEvent(this, ev);
        } catch (Exception e) {
            AgentService.log(this, "CALL_STATE report error: " + e.getMessage());
        }
    }

    private void applyAiAudioRoute() {
        try {
            CallAudioState cas = getCallAudioState();
            if (cas == null) return;
            SharedPreferences p = AgentService.prefs(this);
            String requested = p.getString("currentAudioRoute", "Phone Speaker");
            String route = requested == null ? "" : requested.toLowerCase();
            int mask = cas.getSupportedRouteMask();
            int target = CallAudioState.ROUTE_SPEAKER;
            if (route.contains("bluetooth") && (mask & CallAudioState.ROUTE_BLUETOOTH) != 0) {
                target = CallAudioState.ROUTE_BLUETOOTH;
            } else if ((route.contains("usb") || route.contains("3.5") || route.contains("wired"))
                    && (mask & CallAudioState.ROUTE_WIRED_HEADSET) != 0) {
                target = CallAudioState.ROUTE_WIRED_HEADSET;
            }
            // A plain USB data cable does not expose the phone as an audio device; without a real
            // wired/USB audio accessory the wired mask bit is absent, so the call stays on speaker.
            if ((mask & target) == 0) target = CallAudioState.ROUTE_SPEAKER;
            if (cas.getRoute() != target) {
                setAudioRoute(target);
                AgentService.log(this, "AI call audio route: " + requested + " -> "
                        + (target == CallAudioState.ROUTE_WIRED_HEADSET ? "wired/USB"
                        : target == CallAudioState.ROUTE_BLUETOOTH ? "bluetooth"
                        : "speaker"));
            }
        } catch (Exception e) {
            AgentService.log(this, "AI audio route error: " + e.getMessage());
        }
    }

    private void handleState(Call call, int state) {
        SharedPreferences p = AgentService.prefs(this);
        int callId = p.getInt("currentCallId", 0);
        int jobId = p.getInt("currentJobId", 0);
        long startMs = p.getLong("callStartMs", 0);
        try {
            if (state == Call.STATE_RINGING || state == Call.STATE_SIMULATED_RINGING) {
                activeCall = call;
                incoming = true;
                reportCallState("ringing", 0);
                openInCallUi();
                AgentService.log(this, "Incoming call ring ho rahi hai");
            } else if (state == Call.STATE_ACTIVE) {
                activeCall = call;
                if (startMs == 0) {
                    startMs = System.currentTimeMillis();
                    p.edit().putLong("callStartMs", startMs).apply();
                }
                AgentService.log(this, "Call ACTIVE ho gayi");
                if (callId > 0) AgentService.reportResult(this, jobId, true, "active", callId, 0, "active");
                // AI calls: apply the requested route; speaker is the fallback for acoustic coupling.
                if (p.getBoolean("currentAiMode", false)) {
                    applyAiAudioRoute();
                }
                reportCallState("active", 0);
                openInCallUi();
            } else if (state == Call.STATE_DISCONNECTED || state == Call.STATE_DISCONNECTING) {
                long dur = startMs > 0 ? (System.currentTimeMillis() - startMs) / 1000 : 0;
                AgentService.log(this, "Call khatam (duration=" + dur + "s)");
                if (callId > 0) AgentService.reportResult(this, jobId, true, "completed", callId, dur, "completed");
                reportCallState("completed", dur);
                p.edit().putInt("currentCallId", 0).putInt("currentJobId", 0).putLong("callStartMs", 0).apply();
                if (activeCall == call) activeCall = null;
                incoming = false;
                closeInCallUi();
            } else if (state == Call.STATE_DIALING) {
                activeCall = call;
                incoming = false;
                AgentService.log(this, "Call DIALING (ring ja rahi hai)");
                if (callId > 0) AgentService.reportResult(this, jobId, true, "ringing", callId, 0, "calling");
                reportCallState("calling", 0);
                openInCallUi();
            } else {
                if (activeCall == null) activeCall = call;
            }
        } catch (Exception e) {
            AgentService.log(this, "DialerService state error: " + e.getMessage());
        }
        notifyListeners();
    }

    private void openInCallUi() {
        try {
            Intent i = new Intent(this, InCallActivity.class);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            startActivity(i);
        } catch (Exception e) {
            AgentService.log(this, "InCallActivity open error: " + e.getMessage());
        }
    }

    private void closeInCallUi() {
        try {
            Intent i = new Intent(InCallActivity.ACTION_CLOSE);
            i.setPackage(getPackageName());
            sendBroadcast(i);
        } catch (Exception ignored) {}
    }

    @Override
    public void onCallAdded(Call call) {
        super.onCallAdded(call);
        activeCall = call;
        try {
            if (call.getDetails() != null && call.getDetails().getHandle() != null) {
                activeNumber = call.getDetails().getHandle().getSchemeSpecificPart();
                if (activeNumber == null) activeNumber = "";
            }
        } catch (Exception ignored) {}
        call.registerCallback(callback);
        handleState(call, call.getState());
    }

    @Override
    public void onCallRemoved(Call call) {
        super.onCallRemoved(call);
        try { call.unregisterCallback(callback); } catch (Exception ignored) {}
        handleState(call, Call.STATE_DISCONNECTED);
    }
}
