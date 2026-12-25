package cloud.khansirai.dialbridge;

import android.content.SharedPreferences;
import android.telecom.Call;
import android.telecom.InCallService;

/**
 * InCallService — required for Khan Sir AI Bridge to act as the default phone app.
 * Reports real call state (ringing/active/disconnected + duration) to the
 * server so the dashboard shows accurate call status instead of stuck
 * "calling".
 */
public class DialerService extends InCallService {

    private final Call.Callback callback = new Call.Callback() {
        @Override
        public void onStateChanged(Call call, int state) {
            handleState(call, state);
        }
    };

    private void handleState(Call call, int state) {
        SharedPreferences p = AgentService.prefs(this);
        int callId = p.getInt("currentCallId", 0);
        int jobId = p.getInt("currentJobId", 0);
        long startMs = p.getLong("callStartMs", 0);
        try {
            if (state == Call.STATE_ACTIVE) {
                if (startMs == 0) {
                    p.edit().putLong("callStartMs", System.currentTimeMillis()).apply();
                }
                AgentService.log(this, "Call ACTIVE ho gayi");
                if (callId > 0) AgentService.reportResult(this, jobId, true, "active", callId, 0, "active");
            } else if (state == Call.STATE_DISCONNECTED || state == Call.STATE_DISCONNECTING) {
                long dur = startMs > 0 ? (System.currentTimeMillis() - startMs) / 1000 : 0;
                AgentService.log(this, "Call khatam (duration=" + dur + "s)");
                if (callId > 0) AgentService.reportResult(this, jobId, true, "completed", callId, dur, "completed");
                p.edit().putInt("currentCallId", 0).putInt("currentJobId", 0).putLong("callStartMs", 0).apply();
            } else if (state == Call.STATE_DIALING) {
                AgentService.log(this, "Call DIALING (ring ja rahi hai)");
                if (callId > 0) AgentService.reportResult(this, jobId, true, "ringing", callId, 0, "calling");
            }
        } catch (Exception e) {
            AgentService.log(this, "DialerService state error: " + e.getMessage());
        }
    }

    @Override
    public void onCallAdded(Call call) {
        super.onCallAdded(call);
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
