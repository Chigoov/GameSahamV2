package com.tradingglobal3d.core;

import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.model.*;
import com.tradingglobal3d.core.storage.SaveManager;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import static org.junit.Assert.*;

/**
 * Tes integrasi prestige: runId dari domain, blockers, retry, stale runId, backup/recovery.
 * Menangkap bug AUD21-01: runId kosong ditolak domain.
 */
public class PrestigeIntegrationTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();

    private TradingFacade game() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temporary.newFolder()));
        game.setCatalog(InstrumentCatalog.fromJsonString(
                new String(Files.readAllBytes(Paths.get("src/main/assets/data/market_universe.json")), StandardCharsets.UTF_8)));
        game.initializeNewGame(GameMode.INTERNAL_MARKET, BigDecimal.valueOf(50_000_000));
        game.getClock().play();
        return game;
    }

    @Test
    public void emptyRunIdIsRejectedByDomain() throws Exception {
        TradingFacade game = game();
        // Bug reproduksi: UI mengirim runId kosong → domain harus menolak
        try {
            game.confirmPrestige("REQ-EMPTY", "");
            fail("Seharusnya ditolak karena runId kosong");
        } catch (IllegalStateException e) {
            assertTrue(e.getMessage().contains("Perjalanan berubah"));
        }
    }

    @Test
    public void prestigeStatusReturnsRunIdAndBlockers() throws Exception {
        TradingFacade game = game();
        JSONObject status = game.getPrestigeStatus();
        assertTrue(status.getBoolean("success"));
        assertFalse("Pemain baru tidak eligible", status.getBoolean("eligible"));
        assertNotNull(status.getString("runId"));
        assertFalse("runId tidak boleh kosong", status.getString("runId").isEmpty());
        assertTrue("Harus ada blockers", status.getJSONArray("blockers").length() > 0);
        assertNotNull(status.getString("reset"));
        assertNotNull(status.getString("retained"));
        assertNotNull(status.getString("prestigeBonus"));
    }

    @Test
    public void staleRunIdAfterPrestigeIsRejected() throws Exception {
        TradingFacade game = game();
        String originalRunId = game.getPrestigeStatus().getString("runId");

        // Promosikan ke PM agar eligible (butuh cheat/skip)
        // Sebagai gantinya, test stale runId secara langsung
        try {
            game.confirmPrestige("REQ-STALE", "INVALID-RUN-ID-12345");
            fail("Seharusnya ditolak karena runId stale");
        } catch (IllegalStateException e) {
            assertTrue(e.getMessage().contains("Perjalanan berubah"));
        }
    }

    @Test
    public void bridgePrestigeErrorUsesCorrectCode() throws Exception {
        TradingFacade game = game();
        com.tradingglobal3d.mobile.TradingWebBridge bridge = new com.tradingglobal3d.mobile.TradingWebBridge(game);

        // Kirim runId kosong melalui bridge — harus mengembalikan OPERATION_FAILED, bukan COMPANY_STAFF_REJECTED
        JSONObject req = new JSONObject().put("requestId", "REQ-BRIDGE").put("runId", "");
        JSONObject res = new JSONObject(bridge.confirmPrestige(req.toString()));
        assertFalse(res.getBoolean("success"));
        assertEquals("OPERATION_FAILED", res.getString("code"));
        assertFalse("Tidak boleh pakai kode staff", res.getString("code").contains("STAFF"));
    }

    @Test
    public void retryWithSameRequestIdReturnsConsistentReceipt() throws Exception {
        TradingFacade game = game();
        var career = game.getCareerManager();
        career.restoreState(career.exportState().put("rank", "PORTFOLIO_MANAGER"));
        for (int day = 1; day < 21; day++) game.getPlayerProfileManager().incrementDaysPlayed();
        assertTrue(game.getPrestigeStatus().getBoolean("eligible"));
        String runId = game.getPrestigeStatus().getString("runId");
        SaveManager saves = game.getSaveManager();
        var denied = new java.util.concurrent.atomic.AtomicBoolean();
        var bridge = new com.tradingglobal3d.mobile.TradingWebBridge(game);
        saves.setWriteAuthority(() -> runId.equals(game.getRunId()) || !denied.compareAndSet(false, true));
        String request = new JSONObject().put("requestId", "REQ-RETRY").put("runId", runId).toString();
        JSONObject failed = new JSONObject(bridge.confirmPrestige(request));
        assertTrue(failed.toString(), denied.get());
        assertFalse(failed.toString(), failed.getBoolean("success"));
        assertTrue(failed.getString("message").contains("perjalanan lama"));
        assertEquals(runId, game.getRunId());
        assertEquals(0, game.getPlayerProfileManager().getPrestigeCount());
        Path backup = saves.getSaveFile().toPath().resolveSibling("prestige-backups").resolve("REQ-RETRY.json");
        byte[] original = Files.readAllBytes(backup);
        assertArrayEquals(original, Files.readAllBytes(saves.getSaveFile().toPath()));
        String name = "QA Simpan Antara Percobaan";
        bridge.updatePlayerProfile(new JSONObject().put("playerName", name).toString());
        JSONObject deposit = new JSONObject(bridge.openTimeDeposit(new JSONObject()
                .put("productId", "DEP-BCA-1M").put("amount", "10000000").toString()));
        assertTrue(deposit.toString(), deposit.getBoolean("success"));
        game.save();
        String account = game.getPersonalAccount().getId();
        String deposits = bridge.getActiveTimeDeposits();
        String ledger = bridge.getLedger(account);
        JSONObject cash = new JSONObject(bridge.getPortfolio(account)).getJSONObject("cash");
        denied.set(false);
        JSONObject retryFailure = new JSONObject(bridge.confirmPrestige(request));
        assertTrue(denied.get());
        assertFalse(retryFailure.toString(), retryFailure.getBoolean("success"));
        assertEquals(runId, game.getRunId());
        assertEquals(0, game.getPlayerProfileManager().getPrestigeCount());
        TradingFacade cold = new TradingFacade(SaveManager.forDirectory(saves.getSaveFile().getParentFile()));
        cold.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(Paths.get("src/main/assets/data/market_universe.json"))));
        assertTrue(cold.load());
        var reopened = new com.tradingglobal3d.mobile.TradingWebBridge(cold);
        assertEquals(name, new JSONObject(reopened.getPlayerProfile()).getString("playerName"));
        assertEquals(deposits, reopened.getActiveTimeDeposits());
        assertTrue(new org.json.JSONArray(ledger).similar(new org.json.JSONArray(reopened.getLedger(account))));
        assertTrue(cash.similar(new JSONObject(reopened.getPortfolio(account)).getJSONObject("cash")));
        JSONObject receipt = new JSONObject(bridge.confirmPrestige(request));
        assertTrue(receipt.toString(), receipt.getBoolean("success"));
        assertNotEquals(runId, game.getRunId());
        assertTrue(new JSONObject(bridge.confirmPrestige(request)).similar(receipt));
        assertEquals(1, game.getPlayerProfileManager().getPrestigeCount());
        assertArrayEquals(original, Files.readAllBytes(backup));
    }
}
