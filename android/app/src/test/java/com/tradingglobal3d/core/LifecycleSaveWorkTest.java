package com.tradingglobal3d.core;

import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.storage.SaveManager;
import com.tradingglobal3d.mobile.TradingWebBridge;
import java.nio.file.*;
import java.time.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class LifecycleSaveWorkTest {
    @Test public void backgroundTransitionCommitsOnceAndRepeatedCheckpointStillCommits() throws Exception {
        var game = new TradingFacade(SaveManager.forDirectory(Files.createTempDirectory("oc-lifecycle-").toFile()));
        String universe = Files.readString(Path.of("src/main/assets/data/market_universe.json"));
        game.setCatalog(InstrumentCatalog.fromJsonString(universe));
        Instant start = Instant.parse("2026-10-19T02:00:00Z");
        game.setRealTimeClock(Clock.fixed(start, ZoneOffset.UTC));
        assertTrue(game.startOrResume());
        long initial = game.getGameTimestamp();
        var commits = new AtomicInteger();
        game.setNotificationCommitListener(commits::incrementAndGet);
        var bridge = new TradingWebBridge(game);
        try {
            game.setRealTimeClock(Clock.fixed(start.plusSeconds(1), ZoneOffset.UTC));
            bridge.beginClockSync(false);
            await(bridge);
            assertEquals("A background transition must not save identical state twice", 1, commits.get());
            assertFalse(game.getClock().isForeground());
            var restored = new TradingFacade(SaveManager.forDirectory(game.getSaveManager().getSaveFile().getParentFile()));
            restored.setCatalog(InstrumentCatalog.fromJsonString(universe));
            assertTrue(restored.load());
            assertEquals(initial + 48000, restored.getGameTimestamp());
            assertFalse(restored.getClock().isForeground());
            assertTrue(restored.reconcileAll());
            bridge.beginClockSync(false);
            await(bridge);
            assertEquals("An explicit later checkpoint still saves", 2, commits.get());
        } finally { bridge.destroy(); }
    }

    private void await(TradingWebBridge bridge) throws Exception {
        long deadline = System.nanoTime() + 30_000_000_000L;
        while (System.nanoTime() < deadline) {
            JSONObject result = new JSONObject(bridge.getClockSyncStatus());
            if (!"PENDING".equals(result.getString("status"))) {
                assertEquals(result.toString(), "COMPLETED", result.getString("status"));
                return;
            }
            Thread.sleep(5);
        }
        fail("Worker did not finish");
    }
}
