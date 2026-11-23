package com.tradingglobal3d.mobile;

import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.storage.SaveManager;
import java.nio.file.*;
import java.time.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class CatalogStartupWorkerTest {
    @Test public void catalogPreparationRunsOffCallerOnceAndBlocksNoAcknowledgement() throws Exception {
        var game = game();
        String universe = Files.readString(Path.of("src/main/assets/data/market_universe.json"));
        var entered = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var count = new AtomicInteger();
        var worker = new AtomicReference<Thread>();
        var bridge = new TradingWebBridge(game, null, () -> {
            worker.set(Thread.currentThread()); count.incrementAndGet(); entered.countDown();
            try { assertTrue(release.await(10, TimeUnit.SECONDS)); game.setCatalog(InstrumentCatalog.fromJsonString(universe)); }
            catch (Exception error) { throw new AssertionError(error); }
        });
        try {
            assertEquals(0, count.get());
            assertEquals("PENDING", new JSONObject(bridge.beginClockSync(true)).getString("status"));
            assertTrue(entered.await(10, TimeUnit.SECONDS));
            assertNotSame(Thread.currentThread(), worker.get());
            assertEquals("PENDING", new JSONObject(bridge.getClockSyncStatus()).getString("status"));
            assertFalse(game.getSaveManager().getSaveFile().exists());
            bridge.beginClockSync(true);
            release.countDown();
            JSONObject committed=await(bridge);
            assertEquals("COMPLETED", committed.getString("status"));
            assertTrue(committed.getBoolean("snapshotCommitted"));
            byte[] durable=Files.readAllBytes(game.getSaveManager().getSaveFile().toPath());
            long savedClock=game.getGameTimestamp();
            game.setRealTimeClock(Clock.fixed(Instant.parse("2026-10-19T02:00:01Z"), ZoneOffset.UTC));
            bridge.beginClockSync(true);
            JSONObject live=await(bridge);
            assertEquals("COMPLETED", live.getString("status"));
            assertFalse(live.getBoolean("snapshotCommitted"));
            assertEquals(savedClock+48000,live.getJSONObject("snapshot").getJSONObject("clock").getLong("timestamp"));
            assertArrayEquals(durable,Files.readAllBytes(game.getSaveManager().getSaveFile().toPath()));
            assertEquals(1, count.get());
            assertTrue(game.reconcileAll());
        } finally { release.countDown(); bridge.destroy(); }
    }

    @Test public void failedCatalogDoesNotCreateSaveAndRetriesOnTheSameWorker() throws Exception {
        var game = game();
        String universe = Files.readString(Path.of("src/main/assets/data/market_universe.json"));
        var attempts = new AtomicInteger();
        var bridge = new TradingWebBridge(game, null, () -> {
            if (attempts.incrementAndGet() == 1) throw new IllegalStateException("QA catalog unavailable");
            try { game.setCatalog(InstrumentCatalog.fromJsonString(universe)); }
            catch (Exception error) { throw new AssertionError(error); }
        });
        try {
            bridge.beginClockSync(true);
            assertEquals("FAILED", await(bridge).getString("status"));
            assertFalse(game.getSaveManager().getSaveFile().exists());
            bridge.beginClockSync(true);
            assertEquals("COMPLETED", await(bridge).getString("status"));
            assertEquals(2, attempts.get());
            assertTrue(game.reconcileAll());
        } finally { bridge.destroy(); }
    }

    private TradingFacade game() throws Exception {
        var game = new TradingFacade(SaveManager.forDirectory(Files.createTempDirectory("oc-catalog-").toFile()));
        game.setRealTimeClock(Clock.fixed(Instant.parse("2026-10-19T02:00:00Z"), ZoneOffset.UTC));
        return game;
    }
    private JSONObject await(TradingWebBridge bridge) throws Exception {
        long deadline = System.nanoTime() + 30_000_000_000L;
        while (System.nanoTime() < deadline) {
            JSONObject state = new JSONObject(bridge.getClockSyncStatus());
            if (!"PENDING".equals(state.getString("status"))) return state;
            Thread.sleep(5);
        }
        throw new AssertionError("Worker did not finish");
    }
}
