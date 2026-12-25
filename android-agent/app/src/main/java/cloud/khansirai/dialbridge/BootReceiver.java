package cloud.khansirai.dialbridge;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.provider.Telephony;

import org.json.JSONObject;

public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (intent == null || intent.getAction() == null) return;

        if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            SharedPreferences p = AgentService.prefs(context);
            if (p.getBoolean("enabled", false)) {
                Intent svc = new Intent(context, AgentService.class);
                try {
                    if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(svc);
                    else context.startService(svc);
                } catch (Exception ignored) {}
            }
            return;
        }

        if (Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction())) {
            try {
                android.telephony.SmsMessage[] msgs = Telephony.Sms.Intents.getMessagesFromIntent(intent);
                if (msgs != null && msgs.length > 0) {
                    JSONObject ev = new JSONObject();
                    ev.put("type", "SMS_RECEIVED");
                    ev.put("from", msgs[0].getOriginatingAddress());
                    StringBuilder body = new StringBuilder();
                    for (android.telephony.SmsMessage m : msgs) body.append(m.getMessageBody());
                    ev.put("body", body.toString());
                    AgentService.reportEvent(context, ev);
                    AgentService.log(context, "Khan Sir's AI Academy Bridge pe SMS aaya: " + msgs[0].getOriginatingAddress());
                }
            } catch (Exception ignored) {}
        }
    }
}
