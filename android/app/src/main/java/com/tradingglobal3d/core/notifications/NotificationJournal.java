package com.tradingglobal3d.core.notifications;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.HashSet;
import java.util.Set;

/** Deduplicates notifications for native delivery or an in-game inbox. */
public final class NotificationJournal {
    public static final long ORDINARY_INTERVAL_MS = 30 * 60_000L;
    private JSONObject state;

    public NotificationJournal(String saved) throws JSONException {
        state = saved == null ? empty() : new JSONObject(saved);
        if (state.getInt("version") != 1) throw new IllegalArgumentException("Versi riwayat notifikasi tidak didukung");
        state.getJSONObject("seen"); state.getJSONObject("pending"); state.getJSONArray("history");
        state.getString("run"); state.getBoolean("ordinaryDelivered");
        if (state.getLong("realHighWater") < 0 || state.getLong("lastOrdinary") < 0)
            throw new IllegalArgumentException("Waktu riwayat notifikasi tidak sah");
        for (String id : keys(state.getJSONObject("seen"))) state.getJSONObject("seen").getString(id);
        for (String id : keys(state.getJSONObject("pending"))) {
            JSONObject event = state.getJSONObject("pending").getJSONObject(id);
            validateEvent(event);
            event.getLong("receivedAt");
            if (!id.equals(event.getString("id"))) throw new IllegalArgumentException("Identitas antrean notifikasi tidak cocok");
        }
        JSONArray history = state.getJSONArray("history");
        if (history.length() > 200) throw new IllegalArgumentException("Riwayat notifikasi melebihi batas");
        for (int i = 0; i < history.length(); i++) { validateEvent(history.getJSONObject(i)); history.getJSONObject(i).getLong("receivedAt"); }
    }

    private static JSONObject empty() throws JSONException {
        return new JSONObject().put("version", 1).put("run", "").put("seen", new JSONObject())
                .put("pending", new JSONObject()).put("history", new JSONArray()).put("realHighWater", 0L)
                .put("lastOrdinary", 0L).put("ordinaryDelivered", false);
    }

    public static JSONObject event(String id, String revision, String category, String title, String text,
                                   boolean reminder, boolean active, boolean important) throws JSONException {
        return new JSONObject().put("id", id).put("revision", revision).put("category", category)
                .put("title", title).put("text", text).put("reminder", reminder)
                .put("active", active).put("important", important);
    }

    public void observe(String run, JSONArray events, boolean foreground, JSONObject preferences, long realNow) throws JSONException {
        if (run == null || run.isEmpty()) throw new IllegalArgumentException("Sesi game belum siap");
        boolean newRun = !run.equals(state.getString("run"));
        boolean baseline = newRun || state.optBoolean("reseed");
        if (newRun) { state = empty(); state.put("run", run); }
        state.put("reseed", false);
        long now = Math.max(realNow, state.getLong("realHighWater"));
        state.put("realHighWater", now);
        JSONObject oldSeen = state.getJSONObject("seen"), seen = new JSONObject();
        JSONObject pending = state.getJSONObject("pending");
        Set<String> activeReminders = new HashSet<>();
        for (int i = 0; i < events.length(); i++) {
            JSONObject event = new JSONObject(events.getJSONObject(i).toString());
            String id = event.getString("id"), category = event.getString("category");
            validateEvent(event);
            if (seen.has(id)) throw new IllegalArgumentException("Identitas notifikasi berulang dalam satu snapshot");
            boolean reminder = event.getBoolean("reminder"), active = event.getBoolean("active");
            String signature = event.getString("revision") + ":" + active;
            seen.put(id, signature);
            if (reminder && active) activeReminders.add(id);
            boolean unchangedSinceOptIn = !oldSeen.has(id) && event.has("initialRevision")
                    && event.getString("revision").equals(event.getString("initialRevision"));
            if (!active || unchangedSinceOptIn || signature.equals(oldSeen.optString(id)) || (baseline && !reminder)) continue;
            event.put("receivedAt", now);
            JSONArray history = state.getJSONArray("history");
            history.put(event);
            // ponytail: retain the latest 200 inbox entries; economic receipts remain in the domain ledger.
            while (history.length() > 200) history.remove(0);
            if (preferences.optBoolean(category, true) && (!foreground || reminder)) pending.put(id, event);
        }
        for (String id : keys(pending)) {
            JSONObject event = pending.getJSONObject(id);
            if (!preferences.optBoolean(event.getString("category"), true)
                    || (foreground && !event.getBoolean("reminder"))
                    || (event.getBoolean("reminder") && !activeReminders.contains(id))) pending.remove(id);
        }
        state.put("seen", seen);
    }

    public JSONArray batch(long realNow, boolean foreground) throws JSONException {
        JSONArray result = new JSONArray();
        if (foreground) return result;
        long now = Math.max(realNow, state.getLong("realHighWater"));
        JSONObject pending = state.getJSONObject("pending");
        boolean important = false;
        for (String id : keys(pending)) if (pending.getJSONObject(id).getBoolean("important")) important = true;
        if (!important && state.getBoolean("ordinaryDelivered") && now - state.getLong("lastOrdinary") < ORDINARY_INTERVAL_MS) return result;
        for (String id : keys(pending)) {
            JSONObject event = pending.getJSONObject(id);
            if (event.getBoolean("important") == important) result.put(new JSONObject(event.toString()));
        }
        return result;
    }

    public void acknowledge(JSONArray delivered, long realNow) throws JSONException {
        boolean ordinary = false;
        for (int i = 0; i < delivered.length(); i++) {
            JSONObject event = delivered.getJSONObject(i);
            JSONObject current = state.getJSONObject("pending").optJSONObject(event.getString("id"));
            if (current != null && current.getString("revision").equals(event.getString("revision"))
                    && current.getLong("receivedAt") == event.getLong("receivedAt")) {
                state.getJSONObject("pending").remove(event.getString("id"));
                ordinary |= !event.getBoolean("important");
            }
        }
        if (ordinary) state.put("lastOrdinary", Math.max(realNow, state.getLong("realHighWater"))).put("ordinaryDelivered", true);
    }

    public void discardPending() throws JSONException { state.put("pending", new JSONObject()); }
    public void discardDisabled(JSONObject preferences) throws JSONException {
        JSONObject pending = state.getJSONObject("pending");
        for (String id : keys(pending)) if (!preferences.optBoolean(pending.getJSONObject(id).getString("category"), true)) pending.remove(id);
    }
    public void reseedReceipts() throws JSONException {
        discardPending(); state.put("seen", new JSONObject()).put("reseed", true);
    }
    public String runId() throws JSONException { return state.getString("run"); }
    public JSONArray history() throws JSONException { return new JSONArray(state.getJSONArray("history").toString()); }
    public JSONArray history(String run) throws JSONException { return runId().equals(run) ? history() : new JSONArray(); }
    public String serialize() { return state.toString(); }

    private static Set<String> keys(JSONObject object) {
        Set<String> result = new java.util.LinkedHashSet<>();
        object.keys().forEachRemaining(result::add);
        return result;
    }

    private static void validateEvent(JSONObject event) throws JSONException {
        String category = event.getString("category");
        if (!("obligations".equals(category) || "orders".equals(category) || "investments".equals(category))
                || event.getString("id").isEmpty() || event.getString("revision").isEmpty())
            throw new IllegalArgumentException("Kategori atau identitas notifikasi tidak sah");
        event.getString("title"); event.getString("text");
        event.getBoolean("reminder"); event.getBoolean("active"); event.getBoolean("important");
        if (event.has("receivedAt") && event.getLong("receivedAt") < 0) throw new IllegalArgumentException("Waktu notifikasi tidak sah");
    }

    public static boolean isQuiet(long realNow, boolean enabled, int startMinute, int endMinute) {
        if (startMinute < 0 || startMinute >= 1440 || endMinute < 0 || endMinute >= 1440)
            throw new IllegalArgumentException("Jam tenang tidak sah");
        if (!enabled) return false;
        int minute = Instant.ofEpochMilli(realNow).atOffset(ZoneOffset.ofHours(7)).getHour() * 60
                + Instant.ofEpochMilli(realNow).atOffset(ZoneOffset.ofHours(7)).getMinute();
        return startMinute == endMinute || (startMinute < endMinute
                ? minute >= startMinute && minute < endMinute : minute >= startMinute || minute < endMinute);
    }
}
