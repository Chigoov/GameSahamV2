package com.tradingglobal3d.core;

import com.tradingglobal3d.core.clock.GameClock;
import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.model.GameMode;
import com.tradingglobal3d.core.model.Money;
import com.tradingglobal3d.core.research.EarningsRelease;
import com.tradingglobal3d.core.research.TerminalTier;
import com.tradingglobal3d.core.storage.SaveManager;
import com.tradingglobal3d.mobile.TradingWebBridge;
import java.io.File;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalTime;
import java.time.ZoneOffset;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import static org.junit.Assert.*;

public class EarningsReleaseTest {
    private static final long REAL = 1795406400000L;
    private static final String BBCA = EarningsRelease.INSTRUMENT;
    @Rule public TemporaryFolder folder = new TemporaryFolder();

    private TradingFacade open(File path, long now) throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(path));
        game.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(Path.of("src/main/assets/data/market_universe.json"))));
        game.setRealTimeClock(Clock.fixed(Instant.ofEpochMilli(now), ZoneOffset.UTC));
        return game;
    }

    @Test public void exactBoundaryAndRestartProjectOneReportWithoutEconomicMutation() throws Exception {
        File path = folder.newFolder();
        TradingFacade game = open(path, REAL);
        GameClock clock = new GameClock(LocalDate.of(2027, 1, 4), LocalTime.NOON);
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("50000000"), clock);
        TradingWebBridge bridge = new TradingWebBridge(game);
        JSONObject scheduled = new JSONObject(bridge.getIssuerEarningsRelease(BBCA, null));
        String id = scheduled.getString("releaseId");
        long time = scheduled.getLong("releaseAt");
        assertEquals("Q4 2026", scheduled.getString("period"));
        assertEquals("Q3 2026", scheduled.getString("comparisonPeriod"));
        assertFalse(new JSONObject(bridge.getIssuerEarningsRelease("IDX:BBRI", id)).getBoolean("success"));
        assertFalse(new JSONObject(bridge.getIssuerEarningsRelease(BBCA, id + "-WRONG")).getBoolean("success"));

        clock.advanceGameSeconds((time - clock.getGameTimestamp()) / 1000 - 1);
        clock.setGameMsRemainder(999);
        JSONObject embargo = new JSONObject(bridge.getIssuerEarningsRelease(BBCA, id));
        assertTrue(embargo.isNull("actual"));
        assertTrue(embargo.isNull("publishedAt"));
        assertEquals(0, count(new JSONArray(bridge.getNewsFeed()), id));
        assertEquals(0, count(new JSONObject(bridge.getResearchFeed()).getJSONArray("news"), id));
        assertFalse(bridge.getNewsFeed().contains("NEWS-02"));
        assertTrue(game.getNewsFeed().stream().anyMatch(article -> article.getId().equals("NEWS-02")));
        assertEquals(1, count(new JSONObject(bridge.getCalendarAgenda()).getJSONArray("events"), id));

        clock.advanceGameSeconds(1);
        clock.setGameMsRemainder(0);
        var ledger = game.getLedger().getEntries().size();
        var cash = game.getPersonalAccount().getAvailableCash(Currency.IDR);
        var orders = game.getOrderManager().getOrdersForAccount(game.getPersonalAccount().getId()).size();
        JSONObject published = new JSONObject(bridge.getIssuerEarningsRelease(BBCA, id));
        assertEquals(time, published.getLong("publishedAt"));
        assertEquals("27500000000000", published.getJSONObject("actual").getString("revenueRaw"));
        assertEquals("3.1", published.getJSONObject("change").getString("netProfitPct"));
        assertEquals("-2.0", published.getJSONObject("change").getString("marginPoints"));
        assertEquals(1, count(new JSONArray(bridge.getNewsFeed()), id));
        assertEquals(1, count(new JSONObject(bridge.getResearchFeed()).getJSONArray("news"), id));
        clock.setGameMsRemainder(1);
        game.getCatalog().getById(BBCA).updatePrice(Money.of(10_500, Currency.IDR), 0);
        assertTrue(published.similar(new JSONObject(bridge.getIssuerEarningsRelease(BBCA, id))));
        assertEquals(ledger, game.getLedger().getEntries().size());
        assertEquals(cash, game.getPersonalAccount().getAvailableCash(Currency.IDR));
        assertEquals(orders, game.getOrderManager().getOrdersForAccount(game.getPersonalAccount().getId()).size());
        game.save();
        TradingFacade reopened = open(path, REAL);
        assertTrue(reopened.startOrResume());
        assertTrue(published.similar(reopened.getIssuerEarningsRelease(BBCA, id)));
        assertEquals(1, count(new JSONArray(reopened.getNewsFeedJson()), id));
    }

    @Test public void legacyAnchorFollowsCatchUpAndFailedCommitCanRetry() throws Exception {
        File path = folder.newFolder();
        TradingFacade original = open(path, REAL);
        original.initializeNewGame(GameMode.INTERNAL_MARKET, BigDecimal.valueOf(50000000));
        original.save();
        var manager = original.getSaveManager();
        Path primary = manager.getSaveFile().toPath();
        JSONObject old = new JSONObject(Files.readString(primary));
        assertNotNull(old.getJSONObject("runtimeState").remove("earningsRelease"));
        Files.writeString(primary, old.toString());
        TradingFacade migrated = open(path, REAL + 1_800_000L);
        migrated.getSaveManager().setWriteAuthority(() -> false);
        assertThrows(IllegalStateException.class, migrated::startOrResume);
        assertEquals("TEMPORARY", migrated.getIssuerEarningsRelease(BBCA, null).getString("code"));
        migrated.getSaveManager().setWriteAuthority(() -> true);
        assertTrue(migrated.startOrResume());
        JSONObject release = migrated.getIssuerEarningsRelease(BBCA, null);
        assertEquals("SCHEDULED", release.getString("state"));
        assertEquals(LocalDate.of(2026, 10, 21).atTime(17, 0).toInstant(ZoneOffset.ofHours(7)).toEpochMilli(),
                release.getLong("releaseAt"));
        migrated.save();
        Files.writeString(primary, "{broken");
        TradingFacade restored = open(path, REAL + 1_800_000L);
        assertFalse(restored.startOrResume());
        assertTrue(restored.hasPendingBackupRecoveryOffer());
        restored.confirmBackupRecovery();
        assertTrue(release.similar(restored.getIssuerEarningsRelease(BBCA, null)));
        restored.initializeNewGame(GameMode.INTERNAL_MARKET, BigDecimal.valueOf(50000000));
        assertNotEquals(release.getString("runId"), restored.getIssuerEarningsRelease(BBCA, null).getString("runId"));
    }

    @Test public void zeroLossAndMissingComparisonHaveHonestDeltas() throws Exception {
        var base = EarningsRelease.schedule("test", LocalDate.of(2027, 4, 2));
        assertEquals("Q1 2027", base.period(0));
        assertEquals("Q4 2026", base.period(1));
        var loss = new EarningsRelease(base.runId(), base.releaseAt(),
                new EarningsRelease.Metrics(BigDecimal.ZERO, BigDecimal.TEN.negate()),
                new EarningsRelease.Metrics(BigDecimal.TEN, BigDecimal.ONE));
        JSONObject change = loss.detail(base.releaseAt()).getJSONObject("change");
        assertTrue(change.isNull("revenuePct"));
        assertTrue(change.isNull("netProfitPct"));
        assertTrue(change.isNull("marginPoints"));
        assertEquals("11", change.getString("netProfitDeltaRaw"));
        var missing = new EarningsRelease(base.runId(), base.releaseAt(), null, base.actual());
        assertTrue(missing.detail(base.releaseAt()).isNull("comparison"));
        assertFalse(missing.detail(base.releaseAt()).has("change"));
    }

    @Test public void offlineReleaseIsOnePublicArticleAcrossAllResearchTiers() throws Exception {
        File path = folder.newFolder();
        TradingFacade game = open(path, REAL);
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("50000000"),
                new GameClock(LocalDate.of(2026, 10, 19), LocalTime.of(16, 59)));
        game.save();
        game = open(path, REAL + 1_802_000L);
        assertTrue(game.startOrResume());
        JSONObject release = game.getIssuerEarningsRelease(BBCA, null);
        assertEquals("PUBLISHED", release.getString("state"));
        String id = release.getString("releaseId");
        assertEquals(release.getLong("releaseAt"), release.getLong("publishedAt"));
        var career = game.getCareerManager();
        career.restoreState(career.exportState().put("rank", "PORTFOLIO_MANAGER"));
        game.deposit("QA-PILOT-USD", game.getPersonalAccount().getId(), Money.of(2_000_000, Currency.USD), "Dana QA");
        TradingWebBridge bridge = new TradingWebBridge(game);
        for (TerminalTier tier : new TerminalTier[]{TerminalTier.BASIC, TerminalTier.PRO, TerminalTier.ENTERPRISE}) {
            if (tier != TerminalTier.BASIC) assertTrue(game.subscribeTerminal(tier));
            JSONObject feed = new JSONObject(bridge.getResearchFeed());
            assertEquals(tier.name(), feed.getString("tier"));
            assertEquals(1, count(feed.getJSONArray("news"), id));
            assertEquals(1, count(feed.getJSONArray("calendar"), id));
            assertFalse(feed.getJSONArray("calendar").toString().contains("CAL-01"));
            assertTrue(release.similar(new JSONObject(bridge.getIssuerEarningsRelease(BBCA, id))));
        }
        assertTrue(game.reconcileAll());
    }

    private static int count(JSONArray rows, String id) {
        int count = 0;
        for (int i = 0; i < rows.length(); i++) if (id.equals(rows.optJSONObject(i).optString("releaseId"))) count++;
        return count;
    }
}
