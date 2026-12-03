package com.tradingglobal3d.core.research;

import com.tradingglobal3d.core.corporate.IpoOffering;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/** Read-only calendar projection shared by WebView and the native comparison. */
public final class CalendarAgenda {
    private static final ZoneId WIB = ZoneId.of("Asia/Jakarta");
    private CalendarAgenda() {}

    public static JSONObject create(long timestamp, String runId, List<IpoOffering> offerings,
                                    List<CalendarEvent> calendar, JSONArray deposits) throws JSONException {
        return create(timestamp, runId, offerings, calendar, deposits, null);
    }

    public static JSONObject create(long timestamp, String runId, List<IpoOffering> offerings,
                                    List<CalendarEvent> calendar, JSONArray deposits, JSONObject earnings) throws JSONException {
        LocalDate today = Instant.ofEpochMilli(timestamp).atZone(WIB).toLocalDate();
        List<JSONObject> events = new ArrayList<>();
        if (earnings != null) events.add(earnings);
        for (IpoOffering ipo : offerings) {
            boolean listed = ipo.isDistributed() && !ipo.getListingDate().isAfter(today);
            boolean canSubscribe = !ipo.isAllotted() && ipo.isOfferingPeriod(today);
            String status = listed ? "Tercatat" : ipo.isAllotted() ? "Penjatahan selesai"
                    : today.isBefore(ipo.getOfferingStartDate()) ? "Akan dibuka"
                    : canSubscribe ? "Penawaran terbuka" : "Penawaran ditutup";
            String title = ipo.getCompanyName() + " (" + ipo.getTicker() + ")";
            String details = "Harga " + ipo.getOfferingPrice().format();
            events.add(entry("ipo-offer:" + ipo.getId(), "IPO", ipo.getOfferingStartDate(), ipo.getOfferingEndDate(),
                    "Penawaran IPO · " + title, details, status, "IPO", canSubscribe ? "Pesan" : "Lihat IPO"));
            events.add(entry("ipo-list:" + ipo.getId(), "IPO", ipo.getListingDate(), ipo.getListingDate(),
                    "Pencatatan IPO · " + title, details, listed ? "Tercatat" : "Terjadwal", "IPO", "Lihat IPO"));
        }
        for (CalendarEvent event : calendar) {
            String category = switch (event.getCategory()) {
                case CORPORATE_ACTION -> "DIV";
                case EARNINGS_RELEASE -> "EARN";
                case MACRO_POLICY, MARKET_HOLIDAY -> "MACRO";
            };
            events.add(entry("research:" + event.getId(), category, event.getDate(), event.getDate(),
                    event.getTitle(), event.getDetails(), event.getCategory().getLabel(),
                    event.getRelatedTicker() == null ? "" : "MARKET", "Lihat pasar"));
        }
        for (int i = 0; i < deposits.length(); i++) {
            JSONObject deposit = deposits.getJSONObject(i);
            long maturity = deposit.getLong("maturityTimestamp");
            LocalDate date = Instant.ofEpochMilli(maturity).atZone(WIB).toLocalDate();
            events.add(entry("deposit:" + deposit.getString("id"), "DEP", date, date,
                    "Jatuh tempo deposito · " + deposit.getString("bankName"),
                    "Pokok " + deposit.getString("principal") + " · Bunga " + deposit.optString("accruedInterest", "Rp 0"),
                    deposit.getBoolean("isMatured") ? "Jatuh tempo" : "Terjadwal", "BANK", "Kelola"));
        }
        events.sort(Comparator.comparing((JSONObject e) -> e.optString("startDate"))
                .thenComparing(e -> e.optString("id")));
        return new JSONObject().put("success", true).put("timestamp", timestamp).put("runId", runId)
                .put("today", today.toString()).put("events", new JSONArray(events));
    }

    private static JSONObject entry(String id, String category, LocalDate start, LocalDate end,
                                    String title, String details, String status, String action, String actionLabel) throws JSONException {
        if (end.isBefore(start)) throw new IllegalArgumentException("Rentang tanggal agenda tidak valid");
        return new JSONObject().put("id", id).put("category", category).put("startDate", start.toString())
                .put("endDate", end.toString()).put("title", title).put("details", details)
                .put("status", status).put("action", action).put("actionLabel", actionLabel);
    }

    public static JSONArray select(JSONObject snapshot, String date, String category) throws JSONException {
        if (!List.of("ALL", "IPO", "DIV", "DEP", "EARN", "MACRO").contains(category))
            throw new IllegalArgumentException("Kategori kalender tidak valid");
        if (date != null) LocalDate.parse(date);
        JSONArray selected = new JSONArray();
        JSONArray events = snapshot.getJSONArray("events");
        for (int i = 0; i < events.length(); i++) {
            JSONObject event = events.getJSONObject(i);
            if (!category.equals("ALL") && !category.equals(event.getString("category"))) continue;
            if (date != null && (date.compareTo(event.getString("startDate")) < 0 || date.compareTo(event.getString("endDate")) > 0)) continue;
            selected.put(event);
        }
        return selected;
    }
}
