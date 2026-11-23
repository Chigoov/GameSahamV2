package com.tradingglobal3d.core;

import com.tradingglobal3d.core.clock.GameClock;
import com.tradingglobal3d.core.economy.LedgerEntryType;
import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.model.GameMode;
import com.tradingglobal3d.core.model.Money;
import com.tradingglobal3d.core.storage.SaveManager;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.LocalDate;
import java.time.LocalTime;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import static org.junit.Assert.*;

public class QualityReviewHandoffRegressionTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();

    private TradingFacade game(LocalTime time) throws Exception {
        var game = new TradingFacade(SaveManager.forDirectory(temporary.newFolder()));
        game.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(Path.of("src/main/assets/data/market_universe.json"))));
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("100000000"),
                new GameClock(LocalDate.of(2026, 10, 19), time));
        return game;
    }

    private JSONObject legacyPolicy(String id) {
        return new JSONObject().put("activePolicy", new JSONObject().put("policyId", id)
                .put("purchasedSession", 0).put("expirySession", 5).put("coveragePercentage", 80)
                .put("premiumAmount", "500000").put("premiumCurrency", "IDR").put("isClaimed", true));
    }

    @Test public void manualSettlementNeverSkipsTimeOrMutatesMoney() throws Exception {
        for (LocalTime time : new LocalTime[]{LocalTime.of(8, 30), LocalTime.of(16, 1), LocalTime.of(23, 59, 59)}) {
            var game = game(time);
            long before = game.getGameTimestamp();
            var cash = game.getPersonalAccount().getTotalCash(Currency.IDR);
            int entries = game.getLedger().getEntryCount();
            try { game.closeDayAndAdvance(); fail("Manual close accepted at " + time); }
            catch (IllegalStateException expected) { }
            try { game.closeDay("MANUAL-" + time); fail("Manual receipt created at " + time); }
            catch (IllegalStateException expected) { }
            assertEquals(before, game.getGameTimestamp());
            assertEquals(cash, game.getPersonalAccount().getTotalCash(Currency.IDR));
            assertEquals(entries, game.getLedger().getEntryCount());
            assertTrue(game.getCareerManager().getSessionReports().isEmpty());
        }
    }

    @Test public void legacyClaimMatchesPolicyRequestAndSurvivesReload() throws Exception {
        var game = game(LocalTime.NOON);
        var account = game.getPersonalAccount();
        long now = game.getGameTimestamp();
        game.getLedger().recordMutation("INS-CLAIM-OLD", account, LedgerEntryType.MISSION_REWARD,
                Money.of(124000, Currency.IDR), true, now - 1000, "Klaim Asuransi lama");
        game.getLedger().recordMutation("INS-CLAIM-NEW", account, LedgerEntryType.MISSION_REWARD,
                Money.of(800000, Currency.IDR), true, now, "Klaim Asuransi baru");
        game.getPortfolioInsuranceService().restoreState(legacyPolicy("NEW"));
        var cash = account.getTotalCash(Currency.IDR);
        for (int i = 0; i < 2; i++) {
            var policy = game.getPortfolioInsuranceStatus().getJSONObject("policy");
            assertEquals("800000", policy.getString("claimedAmountRaw"));
            assertEquals(now, policy.getLong("claimedTimestamp"));
            assertEquals(cash, game.getPersonalAccount().getTotalCash(Currency.IDR));
            game.save();
            assertTrue(game.load());
        }
        assertTrue(game.reconcileAll());
    }

    @Test public void legacyClaimWithMissingOrForeignReceiptDoesNotInventDetails() throws Exception {
        var game = game(LocalTime.NOON);
        game.getLedger().recordMutation("INS-CLAIM-FOREIGN", game.getAccount("ACC-NPC-MM-01"),
                LedgerEntryType.MISSION_REWARD, Money.of(800000, Currency.IDR), true,
                game.getGameTimestamp(), "Klaim Asuransi akun lain");
        for (String id : new String[]{"MISSING", "FOREIGN"}) {
            game.getPortfolioInsuranceService().restoreState(legacyPolicy(id));
            var policy = game.getPortfolioInsuranceStatus().getJSONObject("policy");
            assertTrue(policy.isNull("claimedAmountRaw"));
            assertEquals(0, policy.getLong("claimedTimestamp"));
        }
    }

    @Test public void currentClaimAmountPersistsAndDuplicateEventDoesNotPayAgain() throws Exception {
        var game = game(LocalTime.NOON);
        long now = game.getGameTimestamp();
        var service = game.getPortfolioInsuranceService();
        service.purchasePolicy(game.getPersonalAccount(), Money.of(1000000, Currency.IDR), 5,
                game.getLedger(), now, 1);
        var paid = service.evaluateMarketCrashClaim(game.getPersonalAccount(), 10, Money.of(155000, Currency.IDR),
                game.getLedger(), now + 1, 1);
        assertEquals(Money.of(124000, Currency.IDR), paid);
        var cash = game.getPersonalAccount().getTotalCash(Currency.IDR);
        assertTrue(service.evaluateMarketCrashClaim(game.getPersonalAccount(), 10, Money.of(155000, Currency.IDR),
                game.getLedger(), now + 1, 1).isZero());
        game.save(); assertTrue(game.load());
        var policy = game.getPortfolioInsuranceStatus().getJSONObject("policy");
        assertEquals("124000", policy.getString("claimedAmountRaw"));
        assertEquals(now + 1, policy.getLong("claimedTimestamp"));
        assertEquals(cash, game.getPersonalAccount().getTotalCash(Currency.IDR));
        assertTrue(game.reconcileAll());
    }
}
