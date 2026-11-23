package com.tradingglobal3d.core.notifications;

import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.model.Account;
import com.tradingglobal3d.core.model.AccountType;
import com.tradingglobal3d.core.trading.Order;
import com.tradingglobal3d.core.loans.LoanContract;
import com.tradingglobal3d.core.economy.LedgerEntry;
import com.tradingglobal3d.core.economy.LedgerEntryType;
import com.tradingglobal3d.core.funds.MutualFund;
import com.tradingglobal3d.core.corporate.ShareholderMeetingAgenda;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;
import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.HashSet;
import java.util.Set;

/** Read under the facade lock, after the caller has committed economic state. */
public final class NotificationSnapshot {
    private NotificationSnapshot() {}

    public static JSONArray capture(TradingFacade facade) throws JSONException {
        JSONArray events = new JSONArray();
        Account personal = facade.getPersonalAccount();
        if (personal == null || facade.getClock() == null) return events;
        LocalDate today = facade.getClock().getCurrentDate();
        Set<String> playerAccounts = new HashSet<>();
        playerAccounts.add(personal.getId());
        for (Account account : facade.getAllAccounts()) if (account.getType() == AccountType.CLIENT) playerAccounts.add(account.getId());
        Set<String> debtAccounts = new HashSet<>(playerAccounts);
        for (var company : facade.getCompanyManager().getAllCompanies()) debtAccounts.add(company.getAccountId());

        for (String accountId : playerAccounts) for (Order order : facade.getOrderManager().getOrdersForAccount(accountId)) {
            if (!order.getStatus().isFinal()) continue;
            String status = order.getStatus().name();
            String label = order.getStatus().getLabel().toLowerCase(java.util.Locale.ROOT);
            events.put(NotificationJournal.event("order:" + order.getId(), status, "orders", "Hasil order",
                    order.getInstrumentId() + ": order " + (order.isBuy() ? "beli" : "jual") + " " + label + ".", false, true, false));
        }
        long marginDeadline = facade.getRiskService().getMarginCallDeadline(personal.getId());
        if (marginDeadline > 0) {
            long remaining = facade.getMarginCallRemainingRealMs();
            reminder(events, "margin:" + marginDeadline, "obligations", "Margin call",
                    "Periksa kecukupan jaminan dan tenggat pada akun margin.", true, true);
            reminder(events, "margin-near:" + marginDeadline, "obligations", "Tenggat margin mendekat",
                    "Kewajiban margin masih belum selesai. Periksa akun margin.", remaining > 0 && remaining <= 30 * 60_000L, true);
        }
        for (LoanContract loan : facade.getInstallmentLoanManager().getAllLoans()) {
            if (!debtAccounts.contains(loan.getAccountId()) || loan.isClosed()) continue;
            JSONArray schedule = loan.getSchedule();
            for (int i = 0; i < schedule.length(); i++) {
                JSONObject installment = schedule.getJSONObject(i);
                if (new BigDecimal(installment.getString("remaining")).signum() <= 0) continue;
                LocalDate due = LocalDate.ofEpochDay(installment.getLong("dueDay"));
                reminder(events, "loan:" + loan.getId() + ":" + due, "obligations", "Cicilan pinjaman",
                        "Cicilan " + loan.getId() + " jatuh tempo " + due + " waktu game.", !due.isAfter(today.plusDays(1)), true);
                break;
            }
        }
        JSONArray subscriptions = facade.getMyIpoSubscriptions();
        for (int i = 0; i < subscriptions.length(); i++) {
            JSONObject sub = subscriptions.getJSONObject(i);
            String id = sub.getString("id"), ticker = sub.getString("ticker"), status = sub.getString("status");
            String end = sub.optString("offeringEndDate");
            if (!end.isEmpty()) reminder(events, "ipo-end:" + id, "investments", "Penawaran IPO berakhir",
                    "Penawaran " + ticker + " berakhir " + end + " waktu game.", "PENDING".equals(status)
                            && today.equals(LocalDate.parse(end)), false);
            if (!"PENDING".equals(status)) events.put(NotificationJournal.event("ipo-result:" + id, status, "investments",
                    "Hasil pemesanan IPO", ticker + ": " + sub.getString("statusLabel") + ". Periksa penjatahan dan pengembalian dana.", false, true, false));
            events.put(NotificationJournal.event("ipo-listed:" + id, "LISTED", "investments", "IPO mulai tercatat",
                    ticker + " sudah tercatat. Periksa saham hasil penjatahan.", false, sub.optBoolean("isListed") && sub.optLong("allottedLots") > 0, false));
        }
        JSONArray offers = facade.getCorporateService().getOffers(personal, today);
        for (int i = 0; i < offers.length(); i++) {
            JSONObject offer = offers.getJSONObject(i);
            LocalDate deadline = LocalDate.parse(offer.getString("deadline"));
            reminder(events, "corporate:" + offer.getString("id"), "investments", "Tenggat aksi korporasi",
                    offer.getString("instrumentId") + ": hak partisipasi berakhir " + deadline + " waktu game.",
                    offer.getBoolean("open") && offer.getLong("availableShares") > 0 && !deadline.isAfter(today.plusDays(1)), false);
            JSONArray participations = offer.getJSONArray("participations");
            for (int j = 0; j < participations.length(); j++) {
                JSONObject participation = participations.getJSONObject(j);
                events.put(NotificationJournal.event("corporate-result:" + participation.getString("requestId"), participation.getString("status"),
                        "investments", "Aksi korporasi selesai", offer.getString("instrumentId") + ": partisipasi sudah diselesaikan.",
                        false, "SETTLED".equals(participation.getString("status")), false));
            }
        }
        for (ShareholderMeetingAgenda agenda : facade.getCorporateService().getAgendas()) {
            LocalDate deadline = agenda.getDeadline();
            reminder(events, "vote:" + agenda.getId(), "investments", "Voting pemegang saham",
                    agenda.getTicker() + ": voting berakhir " + deadline + " waktu game.",
                    !agenda.isClosed() && !agenda.hasVoted(personal.getId()) && agenda.getEntitledShares(personal.getId()) > 0
                            && !deadline.isAfter(today.plusDays(1)) && !deadline.isBefore(today), false);
        }
        for (var action : facade.getCorporateService().getCorporateActions()) {
            if (!action.isExecuted() || !facade.getCorporateService().receivedSplit(action.getId(), personal.getId())) continue;
            events.put(NotificationJournal.event("split:" + action.getId(), "EXECUTED", "investments", action.getType().getLabel() + " selesai",
                    action.getTicker() + ": jumlah saham dan harga sudah disesuaikan.", false, true, false));
        }
        JSONArray deposits = facade.getActiveTimeDeposits();
        for (int i = 0; i < deposits.length(); i++) {
            JSONObject deposit = deposits.getJSONObject(i);
            reminder(events, "deposit:" + deposit.getString("id"), "investments", "Deposito jatuh tempo",
                    deposit.getString("bankName") + ": periksa status pencairan deposito.", deposit.getBoolean("isMatured"), false);
        }
        for (MutualFund fund : facade.getMutualFundManager().getAllFunds()) {
            JSONArray orders = fund.getOrderReceipts(personal.getId());
            for (int i = 0; i < orders.length(); i++) {
                JSONObject order = orders.getJSONObject(i);
                events.put(NotificationJournal.event("fund:" + order.getString("receiptId"), order.getString("status"), "investments",
                        "Transaksi reksa dana selesai", fund.getName() + ": " + ("SUBSCRIBE".equals(order.getString("side")) ? "pembelian" : "pencairan")
                                + " sudah diselesaikan.", false, "SETTLED".equals(order.getString("status")), false));
            }
        }
        for (String accountId : playerAccounts) for (LedgerEntry entry : facade.getLedger().getEntriesForAccount(accountId)) {
            if (!entry.isCredit()) continue;
            boolean dividend = entry.getType() == LedgerEntryType.DIVIDEND;
            if (!dividend && entry.getType() != LedgerEntryType.TIME_DEPOSIT_MATURITY) continue;
            events.put(NotificationJournal.event("ledger:" + entry.getId(), "POSTED", "investments",
                    dividend ? "Dividen diterima" : "Deposito dicairkan", entry.getDescription(), false, true, false));
        }
        return events;
    }

    private static void reminder(JSONArray events, String id, String category, String title, String text, boolean active, boolean important) throws JSONException {
        events.put(NotificationJournal.event(id, "DUE", category, title, text, true, active, important));
    }
}
