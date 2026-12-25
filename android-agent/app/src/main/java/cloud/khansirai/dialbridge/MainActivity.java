package cloud.khansirai.dialbridge;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

public class MainActivity extends Activity {

    private static final int REQ_PERM = 7;
    private static final int REQ_DIALER_ROLE = 9;
    private static final String DEFAULT_SERVER = "https://calling.khansirai.cloud";

    private boolean lastDialerRole = false;

    private EditText serverInput, roomInput, codeInput;
    private TextView statusText, logText, phoneBattery, phoneNetwork, phoneSim, phoneHeadset;
    private ScrollView logScroll;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final Runnable refresher = new Runnable() {
        @Override public void run() { refreshUi(); ui.postDelayed(this, 2000); }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_main);

        serverInput = findViewById(R.id.serverUrlInput);
        roomInput = findViewById(R.id.roomIdInput);
        codeInput = findViewById(R.id.codeInput);
        statusText = findViewById(R.id.statusText);
        logText = findViewById(R.id.logText);
        logScroll = findViewById(R.id.logScroll);
        phoneBattery = findViewById(R.id.phoneBattery);
        phoneNetwork = findViewById(R.id.phoneNetwork);
        phoneSim = findViewById(R.id.phoneSim);
        phoneHeadset = findViewById(R.id.phoneHeadset);

        SharedPreferences p = AgentService.prefs(this);
        serverInput.setText(p.getString("serverUrl", DEFAULT_SERVER));
        roomInput.setText(p.getString("roomId", ""));
        codeInput.setText("");

        Button btnPair = findViewById(R.id.btnStart);
        Button btnStop = findViewById(R.id.btnStop);
        Button btnBattery = findViewById(R.id.btnBattery);
        Button btnDefaultDialer = findViewById(R.id.btnDefaultDialer);
        if (btnDefaultDialer != null) btnDefaultDialer.setOnClickListener(v -> requestDefaultDialerRole());

        btnPair.setOnClickListener(v -> pairAndStart());
        btnStop.setOnClickListener(v -> {
            p.edit().putBoolean("enabled", false).putBoolean("running", false).apply();
            stopService(new Intent(this, AgentService.class));
            AgentService.log(this, "User ne agent band kiya");
            Toast.makeText(this, "Khan Sir's AI Academy Bridge band ho gaya", Toast.LENGTH_SHORT).show();
            refreshUi();
        });
        btnBattery.setOnClickListener(v -> openBatterySettings());
        refreshUi();
    }

    private void pairAndStart() {
        String server = AgentService.trimSlash(serverInput.getText().toString().trim());
        String room = roomInput.getText().toString().trim();
        String code = codeInput.getText().toString().trim();
        if (server.isEmpty() || room.isEmpty() || code.isEmpty()) {
            Toast.makeText(this, "Server URL, Room ID aur 6-digit pairing code teeno bharo (dashboard se banao)", Toast.LENGTH_LONG).show();
            return;
        }
        Toast.makeText(this, "Pair ho raha hai…", Toast.LENGTH_SHORT).show();
        new Thread(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("roomId", room); body.put("pairingCode", code); body.put("deviceName", Build.MODEL);
                HttpURLConnection c = (HttpURLConnection) new URL(server + "/api/device/pair").openConnection();
                c.setRequestMethod("POST"); c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json");
                c.setConnectTimeout(10000); c.setReadTimeout(15000);
                try (OutputStream os = c.getOutputStream()) { os.write(body.toString().getBytes(StandardCharsets.UTF_8)); }
                int status = c.getResponseCode();
                if (status != 200) {
                    ui.post(() -> Toast.makeText(this, "Pair fail (HTTP " + status + ") — code expire to nahi? Dobara banao", Toast.LENGTH_LONG).show());
                    return;
                }
                BufferedReader r = new BufferedReader(new InputStreamReader(c.getInputStream(), StandardCharsets.UTF_8));
                StringBuilder sb = new StringBuilder(); String line;
                while ((line = r.readLine()) != null) sb.append(line);
                JSONObject resp = new JSONObject(sb.toString());
                String token = resp.optString("token");
                AgentService.prefs(this).edit()
                        .putString("serverUrl", server).putString("roomId", room)
                        .putString("deviceToken", token).putBoolean("enabled", true).apply();
                AgentService.log(this, "Bridge Successful — Connected! Room=" + room);
                ui.post(() -> {
                    requestPermissionsIfNeeded();
                    startAgentService();
                    Toast.makeText(this, "Bridge Successful — Connected!", Toast.LENGTH_LONG).show();
                    refreshUi();
                });
            } catch (Exception e) {
                ui.post(() -> Toast.makeText(this, "Pair fail: " + e.getMessage(), Toast.LENGTH_LONG).show());
            }
        }).start();
    }

    @Override protected void onResume() {
        super.onResume();
        ui.removeCallbacks(refresher);
        ui.post(refresher);
        // User may have changed the phone app from ColorOS/Android Settings and come back.
        boolean held = isDefaultDialer();
        if (held && !lastDialerRole) {
            AgentService.log(this, "Khan Sir's AI Academy DEFAULT PHONE APP ban gaya (Settings se)");
            Toast.makeText(this, "Default Phone App set ho gaya!", Toast.LENGTH_LONG).show();
            AgentService.pushDeviceStatus(this);
        }
        lastDialerRole = held;
    }
    @Override protected void onPause() { ui.removeCallbacks(refresher); super.onPause(); }

    private void refreshUi() {
        SharedPreferences p = AgentService.prefs(this);
        boolean running = p.getBoolean("running", false);
        boolean enabled = p.getBoolean("enabled", false);
        String status = running ? "Bridge Successful — Connected\nSIM calls + SMS + IVR ready"
                : enabled ? "Bridge starting…" : "Bridge not connected — Pair & Connect dabayein";
        boolean callPerm = checkSelfPermission(Manifest.permission.CALL_PHONE) == PackageManager.PERMISSION_GRANTED;
        boolean smsPerm = checkSelfPermission(Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED;
        statusText.setText(status + "\nCall permission: " + (callPerm ? "OK" : "MISSING") + " | SMS permission: " + (smsPerm ? "OK" : "MISSING"));
        statusText.setTextColor(running ? 0xFF8CF2B8 : 0xFFFFFFFF);

        int battery = p.getInt("lastBattery", -1);
        String network = p.getString("lastNetwork", "—");
        int simCount = p.getInt("lastSimCount", 0);
        String headset = p.getString("lastHeadset", "—");
        if (phoneBattery != null) phoneBattery.setText("🔋 Battery " + (battery >= 0 ? battery + "%" : "—"));
        if (phoneNetwork != null) phoneNetwork.setText("📶 " + (network.isEmpty() ? "—" : network));
        if (phoneSim != null) phoneSim.setText("📱 SIM " + (simCount > 0 ? "×" + simCount : "—"));
        if (phoneHeadset != null) phoneHeadset.setText("🎧 " + (headset == null || headset.isEmpty() ? "—" : headset));

        String log = p.getString("log", "");
        logText.setText(log);
        logScroll.post(() -> logScroll.fullScroll(View.FOCUS_DOWN));
    }

    private void requestPermissionsIfNeeded() {
        List<String> needed = new ArrayList<>();
        String[] perms = { Manifest.permission.CALL_PHONE, Manifest.permission.SEND_SMS,
                Manifest.permission.READ_PHONE_STATE, Manifest.permission.RECEIVE_SMS,
                Manifest.permission.READ_SMS, Manifest.permission.MODIFY_AUDIO_SETTINGS };
        for (String perm : perms) {
            if (checkSelfPermission(perm) != PackageManager.PERMISSION_GRANTED) needed.add(perm);
        }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS);
        }
        if (!needed.isEmpty()) requestPermissions(needed.toArray(new String[0]), REQ_PERM);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_PERM) return;
        refreshUi();
    }

    private void startAgentService() {
        Intent intent = new Intent(this, AgentService.class);
        try {
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent); else startService(intent);
        } catch (Exception e) {
            Toast.makeText(this, "Service shuru nahi hui: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    private boolean isDefaultDialer() {
        try {
            if (Build.VERSION.SDK_INT >= 29) {
                android.app.role.RoleManager rm =
                        (android.app.role.RoleManager) getSystemService(ROLE_SERVICE);
                return rm != null && rm.isRoleHeld(android.app.role.RoleManager.ROLE_DIALER);
            }
        } catch (Exception ignored) {}
        return false;
    }

    private void requestDefaultDialerRole() {
        if (isDefaultDialer()) {
            Toast.makeText(this, "Khan Sir's AI Academy already Default Phone App hai", Toast.LENGTH_LONG).show();
            return;
        }
        try {
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q) {
                android.app.role.RoleManager rm =
                        (android.app.role.RoleManager) getSystemService(ROLE_SERVICE);
                if (rm != null && rm.isRoleAvailable(android.app.role.RoleManager.ROLE_DIALER)) {
                    Intent intent = rm.createRequestRoleIntent(android.app.role.RoleManager.ROLE_DIALER);
                    startActivityForResult(intent, REQ_DIALER_ROLE);
                    AgentService.log(this, "Default Phone App role dialog khola");
                    return;
                }
                AgentService.log(this, "RoleManager ROLE_DIALER available nahi — Settings khol rahe hain");
            }
        } catch (Exception e) {
            AgentService.log(this, "RoleManager fail: " + e.getMessage());
        }
        openDefaultPhoneAppSettings();
    }

    /** Opens Android/ColorOS Default apps settings; direct phone-app screens are tried first. */
    private void openDefaultPhoneAppSettings() {
        Intent[] candidates = new Intent[] {
                new Intent("android.settings.MANAGE_DEFAULT_APPS_SETTINGS"),
                new Intent("com.android.settings.MANAGE_DEFAULT_APPS_SETTINGS"),
                new Intent("com.coloros.settings.action.DEFAULT_APP_SETTINGS"),
                new Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS),
        };
        for (Intent intent : candidates) {
            try {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
                AgentService.log(this, "Default apps Settings khol diya: " + intent.getAction());
                Toast.makeText(this, "Default apps > Phone app > Khan Sir's AI Academy select karo", Toast.LENGTH_LONG).show();
                return;
            } catch (Exception ignored) {}
        }
        try {
            Intent detail = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getPackageName()));
            detail.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(detail);
            Toast.makeText(this, "Settings > Apps > Default apps > Phone app me Khan Sir's AI Academy chuno", Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            Toast.makeText(this, "Settings > Apps > Default apps > Phone app > Khan Sir's AI Academy select karo", Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_DIALER_ROLE) return;
        boolean held = isDefaultDialer();
        if (resultCode == RESULT_OK || held) {
            lastDialerRole = true;
            AgentService.log(this, "Khan Sir's AI Academy DEFAULT PHONE APP ban gaya!");
            AgentService.pushDeviceStatus(this);
            Toast.makeText(this, "Default Phone App set ho gaya!", Toast.LENGTH_LONG).show();
            refreshUi();
            return;
        }
        // ColorOS/some OEMs cancel the role dialog without letting the user pick the app.
        // Send the user straight to the system Default apps screen instead of stopping here.
        AgentService.log(this, "Role dialog cancel (code " + resultCode + ") — Default apps Settings khol rahe hain");
        Toast.makeText(this, "System dialog cancel hua — Settings me Phone app chuno", Toast.LENGTH_LONG).show();
        openDefaultPhoneAppSettings();
        refreshUi();
    }

    private void openBatterySettings() {
        try {
            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
            intent.setData(Uri.parse("package:" + getPackageName()));
            startActivity(intent);
        } catch (Exception e) {
            try { startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); }
            catch (Exception ignored) { Toast.makeText(this, "Settings > Battery > is app ko Unrestricted karo", Toast.LENGTH_LONG).show(); }
        }
    }
}
