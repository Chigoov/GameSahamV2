package com.tradingglobal3d.core;

import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.model.Money;
import com.tradingglobal3d.core.research.*;
import com.tradingglobal3d.core.storage.SaveManager;
import com.tradingglobal3d.core.trading.TradeFill;
import java.nio.file.*;
import java.time.*;
import java.util.*;
import org.junit.Test;
import static org.junit.Assert.*;

public class StartupWorkReductionTest {
    @Test public void batchedTargetsMatchSingleReadsAcrossExpiryConflictAndRestore() throws Exception {
        ResearchService research = new ResearchService();
        LocalDate day = LocalDate.of(2026, 11, 1);
        long gameAt = day.atTime(9, 0).toInstant(ZoneOffset.ofHours(7)).toEpochMilli();
        long realAt = 1_000_000;
        research.observeWorldTime(gameAt, realAt, false);
        for (int i = 0; i < 3; i++) {
            String ticker = i < 2 ? "NEWS" : "OTHER";
            double percent = i == 0 ? .05 : -.03;
            research.addNews(new NewsArticle("E" + i, "QA", "QA", NewsArticle.Category.COMPANY,
                    ticker, percent, gameAt, i == 0 ? 60 : 120));
            research.registerNewsTarget(new NewsPriceTarget("T" + i, "E" + i, ticker, TerminalTier.PRO,
                    "QA", false, percent, Money.of(10000, Currency.IDR), null, day));
        }
        List<String> tickers = Arrays.asList("NEWS", "news", "IDX:NEWS", "OTHER", "MISSING", null, "NEWS");
        assertBatch(research, tickers);
        assertEquals(Money.of(10200, Currency.IDR), research.getActiveNewsTargets(tickers).get("NEWS").getTargetPrice());
        research.observeWorldTime(gameAt + 61 * 60000L * 48, realAt + 61 * 60000L, false);
        assertBatch(research, tickers);
        assertEquals(Money.of(9700, Currency.IDR), research.getActiveNewsTargets(tickers).get("NEWS").getTargetPrice());
        ResearchService restored = new ResearchService();
        restored.restoreState(research.exportState());
        assertEquals("Restoring indexed articles must retain their real-time effect deadlines",
                research.exportState().getJSONArray("newsEffects").toString(), restored.exportState().getJSONArray("newsEffects").toString());
        assertBatch(restored, tickers);
        restored.observeWorldTime(gameAt + 121 * 60000L * 48, realAt + 121 * 60000L, false);
        assertTrue(restored.getActiveNewsTargets(tickers).isEmpty());
    }

    private void assertBatch(ResearchService research, List<String> tickers) {
        var batch = research.getActiveNewsTargets(tickers);
        for (String ticker : tickers) {
            NewsPriceTarget one = research.getActiveNewsTarget(ticker), many = batch.get(ticker);
            assertEquals(one == null, many == null);
            if (one != null) {
                assertEquals(one.getId(), many.getId());
                assertEquals(one.getReferencePrice(), many.getReferencePrice());
                assertEquals(one.getTargetPrice(), many.getTargetPrice());
                assertEquals(one.getTargetPercent(), many.getTargetPercent(), 0);
            }
        }
    }

    @Test public void fillProgressSurvivesSlidingWindowAndFullCursorEvictionWithoutDuplicates() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(Files.createTempDirectory("oc-fill-").toFile()));
        game.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(Path.of("src/main/assets/data/market_universe.json"))));
        game.setRealTimeClock(Clock.fixed(Instant.parse("2026-10-19T02:00:00Z"), ZoneOffset.UTC));
        assertTrue(game.startOrResume());
        var book = game.getMarketEngine().getBook("IDX:BBCA");
        if (book == null) book = game.getMarketEngine().getOrCreateBook(game.getCatalog().getById("IDX:BBCA"));
        var evaluate = TradingFacade.class.getDeclaredMethod("evaluateRecordedCareerProgress");
        evaluate.setAccessible(true);
        for (int round = 0; round < 3; round++) {
            for (int i = 0; i < 501; i++) book.recordFill(new TradeFill("NPC-" + round + "-" + i,
                    "B", "S", "ACC-NPC-RETAIL-01", "ACC-NPC-MM-01", "IDX:BBCA", Money.of(10000, Currency.IDR), 100, game.getGameTimestamp()));
            String id = "PLAYER-" + round;
            book.recordFill(new TradeFill(id, "B", "S", "ACC-NPC-MM-01", game.getPersonalAccount().getId(),
                    "IDX:BBCA", Money.of(10000, Currency.IDR), 100, game.getGameTimestamp())
                    .withSellerRealizedNetPnL(Money.of(1000, Currency.IDR)));
            evaluate.invoke(game);
            assertTrue(game.getPlayerProfileManager().hasRecordedFill(id));
            int count = game.getPlayerProfileManager().exportState().getInt("closedTradesCount");
            evaluate.invoke(game);
            assertEquals(count, game.getPlayerProfileManager().exportState().getInt("closedTradesCount"));
            assertEquals(round + 1, count);
        }
    }
}
