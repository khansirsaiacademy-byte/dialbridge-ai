package cloud.khansirai.dialbridge;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;

import java.util.Locale;

/**
 * In-call screen: caller number, live timer, keypad (DTMF -> server IVR),
 * mute, speaker, hold and end call. Driven from DialerService's active Call.
 */
public class InCallActivity extends Activity implements DialerService.Listener {

    public static final String ACTION_CLOSE = "cloud.khansirai.dialbridge.CLOSE_INCALL";
    private static final String[] KEYS = {"1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "0", "#"};

    private final Handler ui = new Handler(Looper.getMainLooper());
    private TextView numberText, stateText, timerText, dtmfText, replyText;
    private Button muteBtn, speakerBtn, holdBtn, endBtn;
    private long startMs = 0;
    private boolean started = false;
    private boolean closed = false;

    private final Runnable ticker = new Runnable() {
        @Override
        public void run() {
            if (closed) return;
            render();
            ui.postDelayed(this, 1000);
        }
    };

    private final BroadcastReceiver closeReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (ACTION_CLOSE.equals(intent.getAction())) finish();
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_in_call);

        numberText = findViewById(R.id.inCallNumber);
        stateText = findViewById(R.id.inCallState);
        timerText = findViewById(R.id.inCallTimer);
        dtmfText = findViewById(R.id.inCallDtmf);
        replyText = findViewById(R.id.inCallReply);
        muteBtn = findViewById(R.id.btnMute);
        speakerBtn = findViewById(R.id.btnSpeaker);
        holdBtn = findViewById(R.id.btnHold);
        endBtn = findViewById(R.id.btnEndCall);

        muteBtn.setOnClickListener(v -> {
            DialerService ds = DialerService.getInstance();
            if (ds != null) ds.toggleMute();
            render();
        });
        speakerBtn.setOnClickListener(v -> {
            DialerService ds = DialerService.getInstance();
            if (ds != null) ds.toggleSpeaker();
            render();
        });
        holdBtn.setOnClickListener(v -> {
            DialerService ds = DialerService.getInstance();
            if (ds != null) ds.toggleHold();
            render();
        });
        endBtn.setOnClickListener(v -> {
            DialerService ds = DialerService.getInstance();
            if (ds != null) ds.hangup();
            else finish();
        });

        wireKeypad();

        try {
            if (Build.VERSION.SDK_INT >= 33) registerReceiver(closeReceiver, new IntentFilter(ACTION_CLOSE), Context.RECEIVER_NOT_EXPORTED);
            else registerReceiver(closeReceiver, new IntentFilter(ACTION_CLOSE));
        } catch (Exception ignored) {}

        // no-op fallback

        long ms = AgentService.prefs(this).getLong("callStartMs", 0);
        if (ms > 0) startMs = ms;
        ui.post(ticker);
    }

    private void wireKeypad() {
        int[] ids = {R.id.key1, R.id.key2, R.id.key3, R.id.key4, R.id.key5, R.id.key6,
                R.id.key7, R.id.key8, R.id.key9, R.id.keyStar, R.id.key0, R.id.keyHash};
        for (int i = 0; i < ids.length; i++) {
            final String digit = KEYS[i];
            View v = findViewById(ids[i]);
            if (v != null) v.setOnClickListener(view -> sendDigit(digit, true));
        }
    }

    private void sendDigit(String digit, boolean tone) {
        DialerService ds = DialerService.getInstance();
        if (ds != null && tone) ds.sendDtmf(digit);
        if (dtmfText != null) {
            String prev = dtmfText.getText().toString();
            if (prev.startsWith("DTMF:")) prev = prev.substring(5).trim();
            String next = (prev + digit);
            if (next.length() > 20) next = next.substring(next.length() - 20);
            dtmfText.setText("DTMF: " + next);
        }
        if (replyText != null) {
            replyText.setText("Key " + digit + " server ko bheja — IVR response SMS/callback jald aayega.");
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        DialerService ds = DialerService.getInstance();
        if (ds != null) {
            ds.addListener(this);
        }
        render();
    }

    @Override
    protected void onPause() {
        DialerService ds = DialerService.getInstance();
        if (ds != null) ds.removeListener(this);
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        closed = true;
        ui.removeCallbacks(ticker);
        try { unregisterReceiver(closeReceiver); } catch (Exception ignored) {}
        super.onDestroy();
    }

    @Override
    public void onCallUiChanged() {
        render();
    }

    private void render() {
        DialerService ds = DialerService.getInstance();
        if (ds == null) {
            if (stateText != null) stateText.setText("Dialer service not ready");
            return;
        }
        if (stateText != null) stateText.setText(stateLabel(ds.getCallState()));
        if (numberText != null) {
            String n = ds.getActiveNumber();
            numberText.setText(n == null || n.isEmpty() ? "Unknown caller" : n);
        }
        if (startMs == 0) {
            long saved = AgentService.prefs(this).getLong("callStartMs", 0);
            if (saved > 0) startMs = saved;
        }
        boolean active = ds.getCallState() == android.telecom.Call.STATE_ACTIVE;
        long elapsed = active && startMs > 0 ? Math.max(0, (System.currentTimeMillis() - startMs) / 1000) : 0;
        if (timerText != null) timerText.setText(String.format(Locale.US, "%02d:%02d", elapsed / 60, elapsed % 60));
        if (muteBtn != null) muteBtn.setText(ds.isMuted() ? "🔇 Unmute" : "🔇 Mute");
        if (speakerBtn != null) speakerBtn.setText(ds.isSpeakerOn() ? "🔊 Speaker ON" : "🔊 Speaker");
        if (holdBtn != null) holdBtn.setText(ds.isHeld() ? "⏸ Unhold" : "⏸ Hold");
        if (numberText != null && ds.isIncoming() && ds.getCallState() == android.telecom.Call.STATE_RINGING) {
            if (endBtn != null) endBtn.setText("✕ Reject");
            if (replyText != null && replyText.getText().toString().isEmpty()) {
                replyText.setText("Incoming call — Answer dabayein ya Reject karein.");
            }
        } else if (endBtn != null) {
            endBtn.setText("✕ End Call");
        }
    }

    private String stateLabel(int state) {
        switch (state) {
            case android.telecom.Call.STATE_DIALING: return "DIALING…";
            case android.telecom.Call.STATE_RINGING: return "INCOMING CALL";
            case android.telecom.Call.STATE_ACTIVE: return "IN CALL · CONNECTED";
            case android.telecom.Call.STATE_HOLDING: return "ON HOLD";
            case android.telecom.Call.STATE_DISCONNECTING:
            case android.telecom.Call.STATE_DISCONNECTED: return "CALL ENDED";
            default: return "IDLE";
        }
    }

    /** Answer a ringing call from the in-call screen (called from layout button if present). */
    public void answerCall(View v) {
        DialerService ds = DialerService.getInstance();
        if (ds != null && ds.getActiveCall() != null) {
            try { ds.getActiveCall().answer(android.telecom.VideoProfile.STATE_AUDIO_ONLY); } catch (Exception ignored) {}
        }
    }
}
