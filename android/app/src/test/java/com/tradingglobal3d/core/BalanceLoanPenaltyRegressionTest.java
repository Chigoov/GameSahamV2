package com.tradingglobal3d.core;

import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.loans.LoanContract;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.model.Money;
import com.tradingglobal3d.core.storage.SaveManager;
import java.io.File;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import static org.junit.Assert.*;

public class BalanceLoanPenaltyRegressionTest {
    private static final long START = Instant.parse("2026-12-05T01:30:00Z").toEpochMilli();
    private static final long HALF_HOUR = 1_800_000L;
    private static final long REAL_DAY = 86_400_000L;
    @Rule public TemporaryFolder qa = new TemporaryFolder();

    private static void time(TradingFacade game, long now) {
        game.setRealTimeClock(Clock.fixed(Instant.ofEpochMilli(now), ZoneOffset.UTC));
    }

    private TradingFacade open(File directory, long now) {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(directory));
        time(game, now);
        assertTrue(game.startOrResume());
        return game;
    }

    private String borrow(TradingFacade game) throws Exception {
        Money principal = Money.of(7_000_000, Currency.IDR);
        JSONObject quote = game.getLoanQuote("LOAN-PERS-02", true, null, principal, 7, null);
        assertEquals("6965000", quote.getString("netCashRaw"));
        JSONObject receipt = game.disburseReviewedLoan("qa-7m", "LOAN-PERS-02", true, null, principal,
                7, null, quote.getString("quoteVersion"));
        assertTrue(receipt.getBoolean("success"));
        assertEquals(Money.of(56_965_000, Currency.IDR), game.getPersonalAccount().getTotalCash(Currency.IDR));
        return receipt.getString("loanId");
    }

    private static void advance(TradingFacade game, long realTime) {
        time(game, realTime);
        game.syncClock();
    }

    private static LoanContract loan(TradingFacade game, String id) {
        return game.getInstallmentLoanManager().getLoan(id);
    }

    @Test public void boundariesPartialPaymentRollbackAndColdReopenReconcile() throws Exception {
        File activeSave = qa.newFolder();
        TradingFacade game = open(activeSave, START);
        String id = borrow(game);
        advance(game, START + 9 * HALF_HOUR);
        LoanContract contract = loan(game, id);
        assertEquals(Money.of(7_000_000, Currency.IDR), contract.getOverduePrincipal());
        JSONArray rows = contract.exportState().getJSONArray("schedule");
        long firstOverdue = rows.getJSONObject(0).getLong("realPenaltyAnchor");
        long fullOverdue = rows.getJSONObject(6).getLong("realPenaltyAnchor");
        assertEquals(6 * HALF_HOUR, fullOverdue - firstOverdue);
        game.save();
        File offlineSave = qa.newFolder();
        java.nio.file.Files.copy(game.getSaveManager().getSaveFile().toPath(), new File(offlineSave, game.getSaveManager().getSaveFile().getName()).toPath());
        advance(game, firstOverdue + REAL_DAY - 1);
        assertEquals(Money.zero(Currency.IDR), contract.getAccruedPenalty());
        advance(game, firstOverdue + REAL_DAY);
        assertEquals(Money.of(50_000, Currency.IDR), contract.getAccruedPenalty());
        advance(game, firstOverdue + REAL_DAY + 1);
        assertEquals(Money.of(50_000, Currency.IDR), contract.getAccruedPenalty());
        long paymentAt = fullOverdue + REAL_DAY;
        advance(game, paymentAt);
        assertEquals(Money.of(350_000, Currency.IDR), contract.getAccruedPenalty());
        TradingFacade offline = open(offlineSave, paymentAt);
        assertEquals(contract.getTotalPayoffAmount(), loan(offline, id).getTotalPayoffAmount());
        assertEquals(game.getPersonalAccount().getTotalCash(Currency.IDR), offline.getPersonalAccount().getTotalCash(Currency.IDR));
        LoanContract projected = LoanContract.restoreFromState(contract.exportState());
        projected.processDailyAccrual(game.getGameTimestamp());
        Money payment = projected.getAccruedInterest().add(projected.getAccruedPenalty()).add(Money.of(2_000_000, Currency.IDR));
        Money priorCash = game.getPersonalAccount().getTotalCash(Currency.IDR);
        JSONObject receipt = game.payLoan("partial-qa", id, payment);
        assertEquals(priorCash.subtract(payment), game.getPersonalAccount().getTotalCash(Currency.IDR));
        assertEquals(Money.of(5_000_000, Currency.IDR), contract.getOverduePrincipal());
        assertEquals(Money.zero(Currency.IDR), contract.getAccruedPenalty());
        long next = paymentAt + REAL_DAY;
        game = open(activeSave, paymentAt - REAL_DAY);
        advance(game, paymentAt);
        assertEquals(Money.zero(Currency.IDR), loan(game, id).getAccruedPenalty());
        for (int i = 0; i < 2; i++) {
            game = open(activeSave, next);
            assertEquals(Money.of(250_000, Currency.IDR), loan(game, id).getAccruedPenalty());
            assertEquals(priorCash.subtract(payment), game.getPersonalAccount().getTotalCash(Currency.IDR));
            assertTrue(receipt.similar(game.payLoan("partial-qa", id, payment)));
            assertTrue(game.getLedger().reconcile(game.getPersonalAccount(), Currency.IDR));
        }
        assertEquals(loan(game, id).getRemainingPrincipal().add(loan(game, id).getAccruedInterest())
                .add(loan(game, id).getAccruedPenalty()), loan(game, id).getTotalPayoffAmount());
    }

    @Test public void legacyAnchorCannotBillBeforeUpgradeAndKeepsReceipts() throws Exception {
        File save = qa.newFolder();
        TradingFacade game = open(save, START);
        String id = borrow(game);
        long lastSeen = START + 9 * HALF_HOUR;
        advance(game, lastSeen);
        Money payment = Money.of(80_000, Currency.IDR);
        JSONObject receipt = game.payLoan("historic-qa", id, payment);
        JSONObject old = loan(game, id).exportState();
        old.remove("realPenaltyNotBefore");
        old.put("lastRealPenaltyTimestamp", lastSeen - REAL_DAY);
        old.put("accruedPenalty", "7500").put("totalPenaltyAssessed", "7500");
        JSONArray rows = old.getJSONArray("schedule");
        for (int i = 0; i < rows.length(); i++) rows.getJSONObject(i).remove("realPenaltyAnchor");
        rows.getJSONObject(0).put("penaltyDue", "7500");
        game.getInstallmentLoanManager().restoreState(new JSONArray().put(old));
        game.save();
        long upgrade = lastSeen + 2 * REAL_DAY;
        game = open(save, upgrade);
        assertEquals(Money.of(7500, Currency.IDR), loan(game, id).getAccruedPenalty());
        Money savedCash = game.getPersonalAccount().getTotalCash(Currency.IDR);
        assertTrue(receipt.similar(game.payLoan("historic-qa", id, payment)));
        assertEquals(savedCash, game.getPersonalAccount().getTotalCash(Currency.IDR));
        assertTrue(game.getLedger().reconcile(game.getPersonalAccount(), Currency.IDR));
    }

    @Test public void oldDailyPenaltyMustNotAccrue() throws Exception {
        TradingFacade game = open(qa.newFolder(), START);
        String id = borrow(game);
        for (int day : new int[] {6, 7}) {
            time(game, START + day * HALF_HOUR);
            game.syncClock();
            JSONObject loan = game.getLoansJson().getJSONArray("loans").getJSONObject(0);
            System.out.println("QA " + day + " hari game: " + loan.getString("accruedPenalty")
                    + " denda, " + loan.getString("accruedInterest") + " bunga");
            assertEquals(id, loan.getString("id"));
        }
        JSONObject loan = game.getLoansJson().getJSONArray("loans").getJSONObject(0);
        assertNotEquals("Rp 0", loan.getString("accruedInterest"));
        assertEquals("Rp 0", loan.getString("accruedPenalty"));
    }
}
