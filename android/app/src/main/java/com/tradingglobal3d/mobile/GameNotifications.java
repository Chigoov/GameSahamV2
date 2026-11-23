package com.tradingglobal3d.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import com.tradingglobal3d.core.notifications.NotificationJournal;
import org.json.JSONArray;
import org.json.JSONObject;

final class GameNotifications {
    static final int JOB_ID = 4801;
    static final int PERMISSION_REQUEST = 4802;
    private final Context context;
    private final SharedPreferences storage;
    private String lastError = "";
    private volatile String scheduleError = "";
    private boolean checkpointHealthy = true;

    GameNotifications(Context context) {
        this.context = context.getApplicationContext();
        storage = this.context.getSharedPreferences("game-notifications", Context.MODE_PRIVATE);
    }

    boolean permissionGranted() {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        return manager != null && manager.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 33
                || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED);
    }

    boolean enabled() {
        return storage.getBoolean("enabled", false) && permissionGranted() && (storage.getBoolean("obligations", true)
                || storage.getBoolean("orders", true) || storage.getBoolean("investments", true));
    }
    boolean optedIn() { return storage.getBoolean("enabled", false); }

    synchronized JSONObject settings() throws Exception {
        return new JSONObject().put("success", true).put("supported", true).put("enabled", storage.getBoolean("enabled", false))
                .put("permissionGranted", permissionGranted()).put("obligations", storage.getBoolean("obligations", true))
                .put("orders", storage.getBoolean("orders", true)).put("investments", storage.getBoolean("investments", true))
                .put("sound", storage.getBoolean("sound", true)).put("quiet", storage.getBoolean("quiet", false))
                .put("quietStart", storage.getInt("quietStart", 1320)).put("quietEnd", storage.getInt("quietEnd", 420))
                .put("error", lastError.isEmpty() ? scheduleError : lastError);
    }

    synchronized JSONObject update(JSONObject values) throws Exception {
        SharedPreferences.Editor editor = storage.edit();
        java.util.Iterator<String> keys = values.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            switch (key) {
                case "enabled": case "obligations": case "orders": case "investments": case "sound": case "quiet":
                    editor.putBoolean(key, values.getBoolean(key)); break;
                case "quietStart": case "quietEnd":
                    int minute = values.getInt(key);
                    if (minute < 0 || minute >= 1440) throw new IllegalArgumentException("Jam tenang tidak sah");
                    editor.putInt(key, minute); break;
                default: throw new IllegalArgumentException("Pengaturan notifikasi tidak dikenal");
            }
        }
        NotificationJournal journal = journal();
        journal.discardDisabled(values);
        if (values.has("enabled") && !values.getBoolean("enabled")) journal.discardPending();
        if (values.optBoolean("enabled") && !storage.getBoolean("enabled", false)) journal.reseedReceipts();
        editor.putString("journal", journal.serialize());
        if (!editor.commit()) throw new java.io.IOException("Pilihan notifikasi belum tersimpan");
        lastError = "";
        schedule();
        if (!storage.getBoolean("enabled", false)) {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null) manager.cancelAll();
        }
        return settings();
    }

    void schedule() {
        JobScheduler scheduler = context.getSystemService(JobScheduler.class);
        if (scheduler == null) { reportScheduleFailure(new IllegalStateException("Penjadwalan Android tidak tersedia")); return; }
        if (!enabled()) { scheduler.cancel(JOB_ID); scheduleError = ""; return; }
        if (scheduler.getPendingJob(JOB_ID) != null) { scheduleError = ""; return; }
        // ponytail: Android's periodic minimum is 15 real minutes; Doze may delay it. No exact-alarm permission.
        int result = scheduler.schedule(new JobInfo.Builder(JOB_ID, new ComponentName(context, NotificationJobService.class))
                .setPeriodic(15 * 60_000L).setPersisted(true).build());
        if (result != JobScheduler.RESULT_SUCCESS) reportScheduleFailure(new IllegalStateException("Android belum menerima jadwal notifikasi"));
        else scheduleError = "";
    }

    synchronized void observe(JSONObject snapshot, boolean foreground) throws Exception {
        if (!storage.getBoolean("enabled", false)) return;
        NotificationJournal journal = journal();
        String oldRun = journal.runId();
        journal.observe(snapshot.getString("run"), snapshot.getJSONArray("events"), foreground, settings(), System.currentTimeMillis());
        persist(journal);
        if (!oldRun.equals(journal.runId())) {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null) manager.cancelAll();
        }
    }

    synchronized void deliver(java.util.function.BooleanSupplier stillRunning) throws Exception {
        if (!enabled() || GameRuntime.foreground || !stillRunning.getAsBoolean()) return;
        if (!checkpointHealthy) throw new java.io.IOException("Checkpoint notifikasi perlu dicoba ulang sebelum pengiriman");
        NotificationJournal journal = journal();
        long now = System.currentTimeMillis();
        JSONArray batch = journal.batch(now, GameRuntime.foreground);
        if (batch.length() == 0) return;
        JSONObject preferences = settings();
        boolean important = batch.getJSONObject(0).getBoolean("important");
        boolean silent = !preferences.getBoolean("sound") || NotificationJournal.isQuiet(now, preferences.getBoolean("quiet"),
                preferences.getInt("quietStart"), preferences.getInt("quietEnd"));
        String channelId = "game_" + (important ? "important" : "ordinary") + (silent ? "_silent" : "_sound");
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        NotificationChannel channel = new NotificationChannel(channelId,
                (important ? "Kewajiban penting" : "Hasil dan investasi") + (silent ? " · senyap" : " · bunyi"),
                silent ? NotificationManager.IMPORTANCE_LOW : NotificationManager.IMPORTANCE_DEFAULT);
        if (silent) { channel.setSound(null, null); channel.enableVibration(false); }
        channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        manager.createNotificationChannel(channel);
        if (manager.getNotificationChannel(channelId).getImportance() == NotificationManager.IMPORTANCE_NONE) return;
        Intent intent = new Intent(context, MainActivity.class).putExtra("open_notification_inbox", true)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent destination = PendingIntent.getActivity(context, 4803, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        String title = batch.length() == 1 ? batch.getJSONObject(0).getString("title") : batch.length() + " pemberitahuan game";
        String text = batch.length() == 1 ? batch.getJSONObject(0).getString("text") : "Buka kotak pesan untuk melihat rinciannya.";
        Notification.InboxStyle style = new Notification.InboxStyle();
        for (int i = 0; i < Math.min(batch.length(), 6); i++) style.addLine(batch.getJSONObject(i).getString("title") + ": " + batch.getJSONObject(i).getString("text"));
        Notification publicVersion = new Notification.Builder(context, channelId).setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("Game Saham").setContentText("Ada pemberitahuan baru. Buka game untuk melihatnya.").build();
        java.util.List<String> keys = new java.util.ArrayList<>();
        for (int i = 0; i < batch.length(); i++) {
            JSONObject event = batch.getJSONObject(i);
            keys.add(new JSONArray().put(event.getString("id")).put(event.getString("revision")).put(event.getLong("receivedAt")).toString());
        }
        java.util.Collections.sort(keys);
        String token = java.util.UUID.nameUUIDFromBytes(keys.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8)).toString();
        String tag = "game:" + journal.runId();
        int notificationId = important ? 1 : 0;
        boolean retry = false;
        for (android.service.notification.StatusBarNotification posted : manager.getActiveNotifications()) {
            if (tag.equals(posted.getTag()) && notificationId == posted.getId()
                    && token.equals(posted.getNotification().extras.getString("deliveryToken"))) retry = true;
        }
        android.os.Bundle extras = new android.os.Bundle();
        extras.putString("deliveryToken", token);
        Notification.Builder builder = new Notification.Builder(context, channelId).setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title).setContentText(text).setStyle(style).setContentIntent(destination)
                .setAutoCancel(true).setOnlyAlertOnce(retry).addExtras(extras).setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(publicVersion);
        if (silent) builder.setGroup("game_silent").setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY);
        Notification notification = builder.build();
        if (!enabled() || GameRuntime.foreground || !stillRunning.getAsBoolean()) return;
        // Stable tag/id replaces a retry after death between notify() and acknowledgement.
        manager.notify(tag, notificationId, notification);
        journal.acknowledge(batch, now);
        persist(journal);
    }

    synchronized JSONArray history(String run) throws Exception { return journal().history(run); }

    private NotificationJournal journal() throws Exception {
        try { return new NotificationJournal(storage.getString("journal", null)); }
        catch (org.json.JSONException | IllegalArgumentException error) {
            reportFailure(error);
            // Seed terminal history again after a corrupt notification checkpoint; never replay the player's old receipts.
            return new NotificationJournal(null);
        }
    }

    private void persist(NotificationJournal journal) throws Exception {
        checkpointHealthy = false;
        if (!storage.edit().putString("journal", journal.serialize()).commit()) throw new java.io.IOException("Riwayat notifikasi belum tersimpan");
        checkpointHealthy = true;
        lastError = "";
    }

    private void reportScheduleFailure(Exception error) {
        scheduleError = error.getMessage();
        android.util.Log.e("GameNotifications", scheduleError, error);
    }

    synchronized void reportFailure(Exception error) {
        checkpointHealthy = false;
        lastError = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
        android.util.Log.e("GameNotifications", lastError, error);
    }
}
