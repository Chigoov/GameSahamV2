package com.tradingglobal3d.core.notifications;

import com.tradingglobal3d.core.corporate.ShareholderMeetingAgenda;
import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.Instrument;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.time.LocalDate;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.TreeSet;

/** Opt-in settings and in-game history, isolated from Android notification permissions. */
public final class IssuerWatch {
    private record Subscription(String firstHolders, TreeSet<String> knownAgendas, LocalDate since) {}
    private record Holder(String id, long shares) {}
    private final Map<String, Subscription> subscriptions = new TreeMap<>();
    private NotificationJournal journal;

    public boolean isEnabled(String instrumentId) {
        return subscriptions.containsKey(instrumentId);
    }

    public void setEnabled(TradingFacade facade, String instrumentId, boolean enabled) throws JSONException {
        if (!enabled) {
            subscriptions.remove(instrumentId);
        } else if (!isEnabled(instrumentId)) {
            Instrument instrument = facade.getCatalog().getById(instrumentId);
            TreeSet<String> agendas = new TreeSet<>();
            for (ShareholderMeetingAgenda agenda : facade.getCorporateService().getAgendas())
                if (matches(instrument, agenda)) agendas.add(agenda.getId());
            subscriptions.put(instrumentId, new Subscription(holders(facade, instrumentId), agendas,
                    facade.getClock().getCurrentDate()));
        }
    }

    private static boolean matches(Instrument instrument, ShareholderMeetingAgenda agenda) {
        return instrument.getId().equals(agenda.getInstrumentId());
    }

    private static String holders(TradingFacade facade, String instrumentId) throws JSONException {
        JSONObject ownership = facade.getIssuerOwnership(instrumentId);
        if (!ownership.getBoolean("supplyReconciled")) return "UNVERIFIED";
        JSONArray source = ownership.getJSONArray("holders");
        List<Holder> major = new ArrayList<>();
        for (int i = 0; i < source.length(); i++) {
            JSONObject row = source.getJSONObject(i);
            if (row.getBoolean("meetsDisclosureThreshold"))
                major.add(new Holder(row.getString("holderId"), row.getLong("quantity")));
        }
        major.sort(Comparator.comparingLong(Holder::shares).reversed().thenComparing(Holder::id));
        JSONArray ids = new JSONArray();
        for (Holder holder : major) ids.put(holder.id());
        return ids.toString();
    }

    public String nextJournal(TradingFacade facade, long realNow) throws JSONException {
        if (subscriptions.isEmpty() && journal == null) return null;
        NotificationJournal staged = new NotificationJournal(journal == null ? null : journal.serialize());
        if (staged.runId().isEmpty()) staged.observe(facade.getRunId(), new JSONArray(), true, new JSONObject(), realNow);
        JSONArray events = new JSONArray();
        LocalDate today = facade.getClock().getCurrentDate();
        var personal = facade.getPersonalAccount();
        JSONArray offers = subscriptions.isEmpty() ? new JSONArray()
                : facade.getCorporateService().getOffers(personal, today);
        for (var entry : subscriptions.entrySet()) {
            String id = entry.getKey();
            Subscription subscription = entry.getValue();
            Instrument instrument = facade.getCatalog().getById(id);
            if (instrument == null) continue;
            String revision = holders(facade, id);
            events.put(event(id, "holders", revision, "Pemegang saham utama berubah",
                    instrument.getTicker() + " · Periksa susunan pemegang saham utama.", false,
                    !"UNVERIFIED".equals(revision)).put("initialRevision", subscription.firstHolders()));
            for (ShareholderMeetingAgenda agenda : facade.getCorporateService().getAgendas()) {
                if (!matches(instrument, agenda)) continue;
                if (!subscription.knownAgendas().contains(agenda.getId()))
                    events.put(event(id, "agenda:" + agenda.getId(), "PUBLISHED", "Agenda RUPS baru",
                            instrument.getTicker() + " · " + agenda.getTitle(), false, true));
                LocalDate deadline = agenda.getDeadline();
                if (agenda.getEntitledShares(personal.getId()) > 0 && !agenda.hasVoted(personal.getId()))
                    addDeadline(events, id, "vote:" + agenda.getId(), instrument.getTicker(), "Voting RUPS", deadline, today,
                            subscription.since(), !agenda.isClosed());
            }
            for (int i = 0; i < offers.length(); i++) {
                JSONObject offer = offers.getJSONObject(i);
                if (id.equals(offer.getString("instrumentId"))
                        && (offer.getLong("availableShares") > 0 || offer.getLong("expiredShares") > 0))
                    addDeadline(events, id, "offer:" + offer.getString("id"), instrument.getTicker(), "Hak partisipasi",
                            LocalDate.parse(offer.getString("deadline")), today, subscription.since(), offer.getBoolean("open"));
            }
        }
        staged.observe(facade.getRunId(), events, true, new JSONObject().put("investments", false), realNow);
        return staged.serialize();
    }

    private static void addDeadline(JSONArray events, String instrumentId, String suffix, String ticker, String label,
            LocalDate deadline, LocalDate today, LocalDate since, boolean open) throws JSONException {
        if (deadline.isBefore(since)) return;
        boolean expired = deadline.isBefore(today);
        boolean near = open && !expired && !deadline.isAfter(today.plusDays(1));
        events.put(event(instrumentId, suffix, expired ? "EXPIRED" : "DUE",
                expired ? "Tenggat aksi korporasi lewat" : "Tenggat aksi korporasi mendekat",
                ticker + " · " + label + " sampai " + deadline + " waktu game.", !expired, expired || near));
    }

    private static JSONObject event(String id, String suffix, String revision, String title, String text,
            boolean reminder, boolean active) throws JSONException {
        return NotificationJournal.event("watch:" + id + ":" + suffix, revision, "investments", title, text,
                reminder, active, false).put("instrumentId", id);
    }

    public void acceptJournal(String serialized) throws JSONException {
        journal = serialized == null ? null : new NotificationJournal(serialized);
    }

    public JSONArray history(String runId, String instrumentId) throws JSONException {
        JSONArray result = new JSONArray();
        if (journal == null) return result;
        JSONArray all = journal.history(runId);
        for (int i = all.length() - 1; i >= 0; i--) {
            JSONObject event = all.getJSONObject(i);
            if (instrumentId == null || instrumentId.equals(event.optString("instrumentId"))) result.put(event);
        }
        return result;
    }

    public JSONObject exportState(String serialized) throws JSONException {
        JSONObject watches = new JSONObject();
        for (var entry : subscriptions.entrySet()) {
            Subscription value = entry.getValue();
            watches.put(entry.getKey(), new JSONObject().put("holders", value.firstHolders())
                    .put("agendas", new JSONArray(value.knownAgendas())).put("since", value.since().toString()));
        }
        return new JSONObject().put("subscriptions", watches).put("journal", serialized == null ? JSONObject.NULL : serialized);
    }

    public static IssuerWatch restore(JSONObject saved, InstrumentCatalog catalog) throws JSONException {
        IssuerWatch result = new IssuerWatch();
        if (saved == null) return result;
        JSONObject watches = saved.getJSONObject("subscriptions");
        var keys = watches.keys();
        while (keys.hasNext()) {
            String id = keys.next();
            if (catalog.getById(id) == null) throw new IllegalArgumentException("Emiten pantauan tidak ditemukan");
            JSONObject row = watches.getJSONObject(id);
            JSONArray initialAgendas = row.getJSONArray("agendas");
            TreeSet<String> ids = new TreeSet<>();
            for (int i = 0; i < initialAgendas.length(); i++)
                if (!ids.add(initialAgendas.getString(i))) throw new IllegalArgumentException("Agenda pantauan duplikat");
            result.subscriptions.put(id, new Subscription(row.getString("holders"), ids, LocalDate.parse(row.getString("since"))));
        }
        result.acceptJournal(saved.isNull("journal") ? null : saved.getString("journal"));
        return result;
    }

    public String currentJournal() {
        return journal == null ? null : journal.serialize();
    }
}
