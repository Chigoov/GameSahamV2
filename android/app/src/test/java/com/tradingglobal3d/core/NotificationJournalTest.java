package com.tradingglobal3d.core;

import com.tradingglobal3d.core.notifications.NotificationJournal;
import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.corporate.ShareholderMeetingAgenda;
import com.tradingglobal3d.core.model.Account;
import com.tradingglobal3d.core.model.AccountType;
import com.tradingglobal3d.core.model.Position;
import com.tradingglobal3d.core.model.GameMode;
import com.tradingglobal3d.core.model.Money;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.storage.SaveManager;
import com.tradingglobal3d.core.trading.*;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.Rule;
import org.junit.rules.TemporaryFolder;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Instant;
import static org.junit.Assert.*;

public class NotificationJournalTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();
    private final JSONObject preferences = new JSONObject();
    private TradingFacade game() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temporary.newFolder()));
        game.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(Path.of("src/main/assets/data/market_universe.json"))));
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("50000000"));
        return game;
    }
    private JSONObject event(String id, boolean reminder, boolean active, boolean important) throws Exception {
        return NotificationJournal.event(id, "DONE", important ? "obligations" : "orders", "Judul", "Isi", reminder, active, important);
    }
    private JSONObject find(TradingFacade game, String id) throws Exception {
        JSONArray events = game.getNotificationSnapshot().getJSONArray("events");
        for (int i = 0; i < events.length(); i++) if (id.equals(events.getJSONObject(i).getString("id"))) return events.getJSONObject(i);
        return null;
    }

    @Test public void baselineSuppressesOldHistoryButAllowsCurrentObligationsAndRetriesAfterReload() throws Exception {
        NotificationJournal journal = new NotificationJournal(null);
        JSONArray snapshot = new JSONArray().put(event("old", false, true, false)).put(event("due", true, true, true));
        journal.observe("run", snapshot, false, preferences, 1000);
        assertEquals("due", journal.batch(1000, false).getJSONObject(0).getString("id"));
        journal = new NotificationJournal(journal.serialize()); // crash before OS acknowledgement
        JSONArray retry = journal.batch(1000, false);
        assertEquals(1, retry.length());
        journal.acknowledge(retry, 1000);
        journal = new NotificationJournal(journal.serialize());
        journal.observe("run", snapshot, false, preferences, 2000);
        assertEquals(0, journal.batch(2000, false).length());
        assertEquals(1, journal.history().length());
    }

    @Test public void issuerWatchPersistsOptInAndRecordsOnlyNewChangesAcrossReload() throws Exception {
        TradingFacade game = game();
        String id = "IDX:BBCA";
        assertFalse(game.getIssuerWatch(id).getBoolean("enabled"));
        assertTrue(game.setIssuerWatch(id, true).getBoolean("enabled"));
        assertEquals(0, game.getIssuerWatch(id).getJSONArray("events").length());

        var instrument = game.getCatalog().getById(id);
        long disclosure = (instrument.getSharesOutstanding() - 1) / 100 + 1;
        Account holder = new Account("QA-MAJOR", "Investor QA", AccountType.FIRM, null);
        BigDecimal price = instrument.getCurrentPrice().getAmount();
        holder.addPosition(new Position("BBCA", "IDX", Currency.IDR, disclosure, price, price));
        game.registerAccount(holder);
        var today = game.getClock().getCurrentDate();
        var agenda = new ShareholderMeetingAgenda("QA-WATCH-AGENDA", "IDX:BBCA", "Agenda QA", "Resolusi QA", today);
        game.getCorporateService().registerAgenda(agenda);
        game.save();

        JSONArray first = game.getIssuerWatch(id).getJSONArray("events");
        assertEquals(2, first.length());
        assertEquals(id, first.getJSONObject(0).getString("instrumentId"));
        assertEquals("watch:IDX:BBCA:agenda:QA-WATCH-AGENDA", first.getJSONObject(0).getString("id"));
        assertEquals("watch:IDX:BBCA:holders", first.getJSONObject(1).getString("id"));
        assertTrue(game.load());
        assertTrue(game.getIssuerWatch(id).getBoolean("enabled"));
        game.save();
        assertEquals(2, game.getIssuerWatch(id).getJSONArray("events").length());
        assertFalse(game.setIssuerWatch(id, false).getBoolean("enabled"));
        game.getCorporateService().registerAgenda(new ShareholderMeetingAgenda("QA-WATCH-OFF", id, "Agenda saat berhenti", "QA", today));
        game.save();
        assertEquals(2, game.getIssuerWatch(id).getJSONArray("events").length());
        assertTrue(game.setIssuerWatch(id, true).getBoolean("enabled"));
        assertEquals(2, game.getIssuerWatch(id).getJSONArray("events").length());
    }

    @Test public void issuerWatchReportsDeadlineAfterCatchupWithoutRepeatingItOnSave() throws Exception {
        TradingFacade game = game();
        var stock = game.getCatalog().getById("IDX:BBCA");
        BigDecimal price = stock.getCurrentPrice().getAmount();
        game.getPersonalAccount().addPosition(new Position("BBCA", "IDX", Currency.IDR, 1000, price, price));
        var today = game.getClock().getCurrentDate();
        var agenda = new ShareholderMeetingAgenda("QA-WATCH-CATCHUP", "IDX:BBCA", "Agenda QA", "QA", today);
        game.getCorporateService().registerAgenda(agenda);
        game.setIssuerWatch("IDX:BBCA", true);

        game.advanceWorldSecondsForTest(4 * 86_400L);
        game.save();
        JSONArray events = game.getIssuerWatch("IDX:BBCA").getJSONArray("events");
        int expired = 0;
        for (int i = 0; i < events.length(); i++) if ("watch:IDX:BBCA:vote:QA-WATCH-CATCHUP".equals(events.getJSONObject(i).getString("id"))) {
            assertEquals("EXPIRED", events.getJSONObject(i).getString("revision"));
            expired++;
        }
        assertEquals(1, expired);
        assertTrue(game.load());
        game.save();
        assertEquals(events.length(), game.getIssuerWatch("IDX:BBCA").getJSONArray("events").length());
    }

    @Test public void normalCooldownImportantBypassClockRollbackAndNewRun() throws Exception {
        NotificationJournal journal = new NotificationJournal(null);
        journal.observe("a", new JSONArray(), false, preferences, 1000);
        JSONArray items = new JSONArray().put(event("first", false, true, false));
        journal.observe("a", items, false, preferences, 2000);
        journal.acknowledge(journal.batch(2000, false), 2000);
        items.put(event("second", false, true, false));
        journal.observe("a", items, false, preferences, 3000);
        assertEquals(0, journal.batch(100, false).length());
        items.put(event("urgent", true, true, true));
        journal.observe("a", items, false, preferences, 3000);
        JSONArray urgent = journal.batch(3000, false);
        assertEquals(1, urgent.length()); assertEquals("urgent", urgent.getJSONObject(0).getString("id"));
        journal.acknowledge(urgent, 3000);
        assertEquals(0, journal.batch(3000, false).length());
        assertEquals(1, journal.batch(2000 + NotificationJournal.ORDINARY_INTERVAL_MS, false).length());
        journal.observe("b", items, false, preferences, 5000);
        assertEquals("b", journal.runId());
        assertEquals(1, journal.history().length()); // only the current reminder, no past-run receipts
    }

    @Test public void foregroundResultsStayInInboxAndResolvedOrDisabledRemindersCannotLeak() throws Exception {
        NotificationJournal journal = new NotificationJournal(null);
        journal.observe("a", new JSONArray(), true, preferences, 1000);
        JSONArray items = new JSONArray().put(event("filled", false, true, false)).put(event("due", true, true, true));
        journal.observe("a", items, true, preferences, 2000);
        assertEquals(0, journal.batch(2000, true).length());
        assertEquals(2, journal.history().length());
        assertEquals(2, journal.history("a").length());
        assertEquals(0, journal.history("another-run-while-disabled").length());
        journal.observe("a", new JSONArray().put(event("filled", false, true, false)), false, preferences, 3000);
        assertEquals(0, journal.batch(3000, false).length());
        items.put(event("other-due", true, true, true));
        journal.observe("a", items, false, new JSONObject().put("obligations", false), 4000);
        assertEquals(0, journal.batch(4000, false).length());
        items.put(event("new-due", true, true, true));
        journal.observe("a", items, false, preferences, 5000);
        assertEquals(1, journal.batch(5000, false).length());
        journal.discardDisabled(new JSONObject().put("obligations", false));
        assertEquals(0, journal.batch(5000, false).length());
    }

    @Test public void inactiveCandidateBecomingReadyIsAnEventEvenWithSameRevision() throws Exception {
        NotificationJournal journal = new NotificationJournal(null);
        journal.observe("a", new JSONArray().put(event("ipo", false, false, false)), false, preferences, 1000);
        journal.observe("a", new JSONArray().put(event("ipo", false, true, false)), false, preferences, 2000);
        assertEquals(1, journal.batch(2000, false).length());
        journal.discardPending();
        assertEquals(0, journal.batch(2000, false).length());
    }

    @Test public void quietHoursUseJakartaAndCrossMidnightIncludingBoundaries() {
        assertTrue(NotificationJournal.isQuiet(Instant.parse("2026-11-11T15:00:00Z").toEpochMilli(), true, 1320, 420));
        assertTrue(NotificationJournal.isQuiet(Instant.parse("2026-11-11T23:59:00Z").toEpochMilli(), true, 1320, 420));
        assertFalse(NotificationJournal.isQuiet(Instant.parse("2026-11-12T00:00:00Z").toEpochMilli(), true, 1320, 420));
        assertFalse(NotificationJournal.isQuiet(0, false, 0, 0));
        assertTrue(NotificationJournal.isQuiet(0, true, 0, 0));
    }

    @Test public void snapshotIncludesOnlyPlayerTerminalOrdersAndReadsWithoutMovingWorld() throws Exception {
        TradingFacade game = game();
        for (String account : new String[]{game.getPersonalAccount().getId(), "ACC-NPC-MM-01"}) {
            Order order = Order.createLimit("done-" + account, "IDX:BBCA", account, OrderSide.BUY, Money.of(100, Currency.IDR), 100, game.getGameTimestamp());
            order.setStatus(OrderStatus.CANCELLED);
            game.getOrderManager().registerOrder(order);
        }
        long timestamp = game.getGameTimestamp();
        String ledger = game.getLedger().getEntries().toString();
        JSONArray events = game.getNotificationSnapshot().getJSONArray("events");
        int results = 0;
        for (int i = 0; i < events.length(); i++) {
            JSONObject event = events.getJSONObject(i);
            assertFalse(event.toString(), event.getString("id").contains("ACC-NPC-MM-01"));
            if (!"orders".equals(event.getString("category"))) continue;
            results++;
            assertEquals("order:done-" + game.getPersonalAccount().getId(), event.getString("id"));
        }
        assertEquals(1, results);
        assertEquals(timestamp, game.getGameTimestamp());
        assertEquals(ledger, game.getLedger().getEntries().toString());
    }

    @Test public void reenablingSeedsDisabledPeriodWithoutLosingInboxOrCurrentReminder() throws Exception {
        NotificationJournal journal = new NotificationJournal(null);
        journal.observe("a", new JSONArray(), true, preferences, 1000);
        journal.observe("a", new JSONArray().put(event("first", false, true, false)), true, preferences, 2000);
        journal.reseedReceipts();
        journal.observe("a", new JSONArray().put(event("first", false, true, false)).put(event("while-off", false, true, false))
                .put(event("due", true, true, true)), true, preferences, 3000);
        assertEquals(2, journal.history().length());
        assertEquals("due", journal.batch(3000, false).getJSONObject(0).getString("id"));
    }

    @Test public void boundedInboxAndStaleAcknowledgementCannotDeleteNewReminder() throws Exception {
        NotificationJournal journal = new NotificationJournal(null);
        journal.observe("a", new JSONArray(), true, preferences, 1000);
        JSONArray events = new JSONArray();
        for (int i = 0; i < 220; i++) events.put(event("receipt-" + i, false, true, false));
        journal.observe("a", events, true, preferences, 2000);
        assertEquals(200, journal.history().length());
        assertEquals("receipt-20", journal.history().getJSONObject(0).getString("id"));
        journal.observe("a", new JSONArray().put(event("due", true, true, true)), false, preferences, 3000);
        JSONArray oldBatch = journal.batch(3000, false);
        journal.observe("a", new JSONArray().put(event("due", true, false, true)), false, preferences, 4000);
        journal.observe("a", new JSONArray().put(event("due", true, true, true)), false, preferences, 5000);
        journal.acknowledge(oldBatch, 5000);
        assertEquals(1, journal.batch(5000, false).length());
        journal = new NotificationJournal(journal.serialize());
        assertEquals(200, journal.history().length());
        assertThrows(IllegalArgumentException.class, () -> new NotificationJournal("{\"version\":2}"));
        JSONObject bad = new JSONObject(journal.serialize()).put("realHighWater", -1);
        assertThrows(IllegalArgumentException.class, () -> new NotificationJournal(bad.toString()));
    }

    @Test public void listenerOnlyRunsAfterSuccessfulCommitAndItsFailureDoesNotUndoSave() throws Exception {
        TradingFacade game = game();
        var manager = game.getSaveManager();
        java.util.concurrent.atomic.AtomicInteger commits = new java.util.concurrent.atomic.AtomicInteger();
        game.setNotificationCommitListener(() -> {
            assertTrue(manager.load().isSuccess());
            commits.incrementAndGet();
            throw new IllegalStateException("Synthetic notification storage failure");
        });
        game.save();
        assertEquals(1, commits.get());
        assertFalse(game.areFinancialWritesBlocked());
        manager.setWriteAuthority(() -> false);
        assertThrows(IllegalStateException.class, game::save);
        assertEquals(1, commits.get());
        assertTrue(manager.load().isSuccess());
    }

    @Test public void splitReceiptUsesExecutionOwnershipSurvivesReloadAndLegacyStateIsAccepted() throws Exception {
        TradingFacade game = game();
        var service = game.getCorporateService();
        var instrument = game.getCatalog().getById("IDX:BBCA");
        var action = new com.tradingglobal3d.core.corporate.CorporateAction("QA-SPLIT", "IDX:BBCA",
                com.tradingglobal3d.core.corporate.CorporateActionType.STOCK_SPLIT, new BigDecimal("2"), Currency.IDR,
                game.getClock().getCurrentDate(), game.getClock().getCurrentDate());
        service.scheduleCorporateAction(action);
        var personal = game.getPersonalAccount();
        personal.addPosition(new com.tradingglobal3d.core.model.Position(instrument.getTicker(), instrument.getExchange().name(), instrument.getCurrency(),
                100, instrument.getCurrentPrice().getAmount(), instrument.getCurrentPrice().getAmount()));
        service.executeStockSplit(action, instrument, game.getAllAccounts(), game.getLedger(), game.getGameTimestamp());
        assertTrue(service.receivedSplit(action.getId(), personal.getId()));
        JSONObject saved = service.exportState();
        service.restoreState(saved);
        assertTrue(service.receivedSplit(action.getId(), personal.getId()));
        boolean eventFound = false;
        JSONArray events = game.getNotificationSnapshot().getJSONArray("events");
        for (int i = 0; i < events.length(); i++) if (events.getJSONObject(i).getString("id").equals("split:" + action.getId())) eventFound = true;
        assertTrue(eventFound);
        saved.remove("splitChanges");
        saved.remove("splitExecutions");
        service.restoreState(saved);
        assertFalse(service.receivedSplit(action.getId(), personal.getId()));
    }

    @Test public void unpaidLoanReminderBelongsToPlayerAndDepositMaturityDoesNotClaimPayment() throws Exception {
        TradingFacade game = game();
        var personal = game.getPersonalAccount();
        var loan = new com.tradingglobal3d.core.loans.LoanContract("QA-LOAN", "LOAN-PERS-01", personal.getId(), Money.of(1000000, Currency.IDR), 7, game.getGameTimestamp());
        var other = new com.tradingglobal3d.core.loans.LoanContract("QA-OTHER", "LOAN-PERS-01", "ACC-NPC-MM-01", Money.of(1000000, Currency.IDR), 7, game.getGameTimestamp());
        game.getInstallmentLoanManager().restoreState(new JSONArray().put(loan.exportState()).put(other.exportState()));
        String due = loan.getSchedule().getJSONObject(0).getString("dueDate");
        assertTrue(find(game, "loan:QA-LOAN:" + due).getBoolean("active"));
        assertNull(find(game, "loan:QA-OTHER:" + due));
        var deposit = game.getTimeDepositManager().openDeposit(personal, "DEP-TENOR-10", Money.of(10000000, Currency.IDR), game.getGameTimestamp(), game.getLedger());
        assertFalse(find(game, "deposit:" + deposit.getId()).getBoolean("active"));
        game.getClock().advanceGameSeconds((deposit.getMaturityTimestamp() - game.getGameTimestamp()) / 1000);
        assertTrue(find(game, "deposit:" + deposit.getId()).getBoolean("active"));
        assertEquals("Deposito jatuh tempo", find(game, "deposit:" + deposit.getId()).getString("title"));
        assertFalse(game.getLedger().getEntriesForAccount(personal.getId()).stream().anyMatch(e -> e.getType() == com.tradingglobal3d.core.economy.LedgerEntryType.TIME_DEPOSIT_MATURITY));
        game.getTimeDepositManager().withdrawDeposit(deposit.getId(), personal, game.getGameTimestamp(), game.getLedger());
        assertNull(find(game, "deposit:" + deposit.getId()));
        boolean paid = false;
        JSONArray events = game.getNotificationSnapshot().getJSONArray("events");
        for (int i = 0; i < events.length(); i++) if ("Deposito dicairkan".equals(events.getJSONObject(i).getString("title"))) paid = true;
        assertTrue(paid);
    }

    @Test public void fundAndIpoResultsBecomeReadyOnlyAfterDomainSettlement() throws Exception {
        TradingFacade game = game();
        var personal = game.getPersonalAccount();
        var fund = game.getMutualFundManager().getFund("FUND-MM-01");
        JSONObject receipt = fund.submitSubscription("QA-NOTIFY-FUND", personal, Money.of(1000000, Currency.IDR), game.getLedger(), game.getGameTimestamp());
        String fundEvent = "fund:" + receipt.getString("receiptId");
        assertFalse(find(game, fundEvent).getBoolean("active"));
        long cutoff = receipt.getLong("expectedSettlement");
        game.getClock().advanceGameSeconds((cutoff - game.getGameTimestamp()) / 1000);
        fund.processCutoff(game.getAccountsMap(), game.getLedger(), game.getGameTimestamp());
        assertEquals("SETTLED", fund.getOrderReceipts(personal.getId()).getJSONObject(0).getString("status"));
        assertTrue(find(game, fundEvent).getBoolean("active"));

        var today = game.getClock().getCurrentDate();
        var ipo = new com.tradingglobal3d.core.corporate.IpoOffering("QA-NOTIFY-IPO", "QANT", "QA Notification", Currency.IDR,
                Money.of(100, Currency.IDR), 100, 1000000, today, today.plusDays(2), today.plusDays(3), today.plusDays(4));
        var service = game.getCorporateService();
        service.registerIpoOffering(ipo);
        var subscription = service.orderIpo(ipo, personal, 1, "QA-IPO-ORDER", game.getGameTimestamp());
        assertNull(find(game, "ipo-result:" + subscription.getId()));
        service.allocateIpo(ipo, 1.0, game.getAccountsMap(), game.getLedger(), game.getGameTimestamp());
        assertTrue(find(game, "ipo-result:" + subscription.getId()).getBoolean("active"));
        assertFalse(find(game, "ipo-listed:" + subscription.getId()).getBoolean("active"));
    }

    @Test public void marginReminderUsesRealDeadlineAcrossGameDaysAndDisappearsAfterRepayment() throws Exception {
        TradingFacade game = game();
        long real = System.currentTimeMillis() + 86400000L;
        game.setRealTimeClock(java.time.Clock.fixed(Instant.ofEpochMilli(real), java.time.ZoneOffset.UTC));
        game.getCareerManager().restoreState(game.getCareerManager().exportState().put("rank", "CHIEF_INVESTMENT_OFFICER"));
        game.takeMarginLoan(Money.of(100000000, Currency.IDR));
        var personal = game.getPersonalAccount();
        game.getLedger().recordMutation("QA-MARGIN-HOLDING", personal, com.tradingglobal3d.core.economy.LedgerEntryType.TRADE_BUY,
                Money.of(150000000, Currency.IDR), false, game.getGameTimestamp(), "Synthetic distressed holding");
        personal.addPosition(new com.tradingglobal3d.core.model.Position("BBCA", "IDX", Currency.IDR, 15000, new BigDecimal("10000"), new BigDecimal("10000")));
        game.getCatalog().getById("IDX:BBCA").updatePrice(Money.of(9000, Currency.IDR), 0);
        game.getRiskService().observeMarginCall(personal, game.getCatalog(), game.getFxService().getMidRate(), real, game.getGameTimestamp());
        long deadline = game.getRiskService().getMarginCallDeadline(personal.getId());
        assertEquals(real + 120 * 60_000L, deadline);
        assertTrue(find(game, "margin:" + deadline).getBoolean("active"));
        assertFalse(find(game, "margin-near:" + deadline).getBoolean("active"));
        game.getClock().advanceGameSeconds(86400);
        assertFalse(find(game, "margin-near:" + deadline).getBoolean("active"));
        game.setRealTimeClock(java.time.Clock.fixed(Instant.ofEpochMilli(deadline - 30 * 60_000L), java.time.ZoneOffset.UTC));
        assertTrue(find(game, "margin-near:" + deadline).getBoolean("active"));
        game.getLedger().recordMutation("QA-MARGIN-RECAPITALIZE", personal, com.tradingglobal3d.core.economy.LedgerEntryType.INITIAL_CAPITAL,
                Money.of(100000000, Currency.IDR), true, game.getGameTimestamp(), "Synthetic repayment capital");
        game.repayMarginLoan(Money.of(100000000, Currency.IDR));
        game.getRiskService().observeMarginCall(personal, game.getCatalog(), game.getFxService().getMidRate(), deadline - 30 * 60_000L, game.getGameTimestamp());
        assertNull(find(game, "margin:" + deadline));
        assertNull(find(game, "margin-near:" + deadline));
    }

    @Test public void corporateReminderRequiresRecordedRightsAndResolvedChoicesDoNotRemainDue() throws Exception {
        TradingFacade game = game();
        var personal = game.getPersonalAccount();
        var instrument = game.getCatalog().getById("IDX:BBCA");
        personal.addPosition(new com.tradingglobal3d.core.model.Position("BBCA", "IDX", Currency.IDR, 100,
                instrument.getCurrentPrice().getAmount(), instrument.getCurrentPrice().getAmount()));
        var service = game.getCorporateService();
        assertFalse(find(game, "corporate:RIGHTS-BBCA").getBoolean("active"));
        JSONArray offers = service.getOffers(personal, game.getClock().getCurrentDate());
        JSONObject rights = null;
        for (int i = 0; i < offers.length(); i++) if ("RIGHTS-BBCA".equals(offers.getJSONObject(i).getString("id"))) rights = offers.getJSONObject(i);
        assertNotNull(rights);
        var target = java.time.LocalDate.parse(rights.getString("deadline")).minusDays(1);
        game.getClock().advanceGameSeconds(java.time.temporal.ChronoUnit.DAYS.between(game.getClock().getCurrentDate(), target) * 86400);
        service.processDate(game.getClock().getCurrentDate(), game.getAccountsMap(), game.getLedger(), game.getGameTimestamp());
        assertTrue(find(game, "corporate:RIGHTS-BBCA").getBoolean("active"));
        assertFalse(find(game, "corporate:BUYBACK-BMRI").getBoolean("active"));
        var agenda = service.getAgenda("RUPS-BBCA-01");
        assertTrue(find(game, "vote:" + agenda.getId()).getBoolean("active"));
        agenda.castVote(personal.getId(), com.tradingglobal3d.core.corporate.ShareholderMeetingAgenda.VoteChoice.FOR, agenda.getEntitledShares(personal.getId()));
        assertFalse(find(game, "vote:" + agenda.getId()).getBoolean("active"));
        service.participateOffer("RIGHTS-BBCA", personal, 10, "QA-NOTIFY-RIGHTS", game.getClock().getCurrentDate(), game.getLedger(), game.getGameTimestamp());
        assertFalse(find(game, "corporate:RIGHTS-BBCA").getBoolean("active"));
        assertFalse(find(game, "corporate-result:QA-NOTIFY-RIGHTS").getBoolean("active"));
        var settlement = java.time.LocalDate.parse(rights.getString("settlementDate"));
        game.getClock().advanceGameSeconds(java.time.temporal.ChronoUnit.DAYS.between(game.getClock().getCurrentDate(), settlement) * 86400);
        service.processDate(game.getClock().getCurrentDate(), game.getAccountsMap(), game.getLedger(), game.getGameTimestamp());
        assertTrue(find(game, "corporate-result:QA-NOTIFY-RIGHTS").getBoolean("active"));
    }
}
