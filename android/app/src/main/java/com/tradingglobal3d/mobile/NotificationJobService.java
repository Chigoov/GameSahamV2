package com.tradingglobal3d.mobile;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.os.SystemClock;
import org.json.JSONObject;

public final class NotificationJobService extends JobService {
    private volatile JobParameters active;

    @Override public boolean onStartJob(JobParameters parameters) {
        GameNotifications notifications = new GameNotifications(this);
        if (!notifications.enabled()) { notifications.schedule(); return false; }
        if (GameRuntime.foreground) return false;
        active = parameters;
        new Thread(() -> {
            boolean retry = false;
            try {
                GameRuntime runtime = GameRuntime.get(this);
                if (active != parameters || GameRuntime.foreground) return;
                if (!runtime.facade.getSaveManager().getSaveFile().isFile() && !runtime.facade.getSaveManager().getBackupFile().isFile()) return;
                runtime.bridge.beginClockSync(false);
                long deadline = SystemClock.elapsedRealtime() + 8 * 60_000L;
                while (runtime.bridge.isClockSyncPending() && active == parameters && SystemClock.elapsedRealtime() < deadline) Thread.sleep(100);
                if (active != parameters || GameRuntime.foreground) return;
                JSONObject status = new JSONObject(runtime.bridge.getClockSyncStatus());
                if (!"COMPLETED".equals(status.optString("status")) || !status.optBoolean("success")) { retry = true; return; }
                runtime.notifications.deliver(() -> active == parameters);
            } catch (Exception error) {
                retry = true;
                android.util.Log.e("GameNotifications", "Background check failed", error);
            } finally {
                boolean reschedule = retry;
                new android.os.Handler(getMainLooper()).post(() -> {
                    if (active == parameters) { active = null; jobFinished(parameters, reschedule); }
                });
            }
        }, "game-notification-job").start();
        return true;
    }

    @Override public boolean onStopJob(JobParameters parameters) {
        if (active == parameters) active = null;
        // Let an in-progress atomic economic save finish on the shared clock worker; a later job can retry delivery.
        return true;
    }
}
