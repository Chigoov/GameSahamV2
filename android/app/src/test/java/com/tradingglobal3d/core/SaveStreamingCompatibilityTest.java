package com.tradingglobal3d.core;

import com.tradingglobal3d.core.clock.GameClock;
import com.tradingglobal3d.core.economy.EconomyLedger;
import com.tradingglobal3d.core.economy.LedgerEntryType;
import com.tradingglobal3d.core.model.*;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.storage.SaveManager;
import com.tradingglobal3d.core.storage.SaveState;
import org.json.JSONObject;
import org.junit.Test;

import java.nio.file.Files;
import java.time.LocalDate;
import java.time.LocalTime;
import java.util.List;

import static org.junit.Assert.*;

public class SaveStreamingCompatibilityTest {
    @Test public void streamedTextSharingPreservesCollisionsAndLongValues() throws Exception {
        var account = new Account("PLAYER", "Pemain", AccountType.PERSONAL, null);
        var state = SaveState.capture(GameMode.INTERNAL_MARKET,
                new GameClock(LocalDate.of(2026, 11, 29), LocalTime.of(9, 30)),
                List.of(account), new EconomyLedger());
        String repeated = "Keterangan lama tetap dapat dibaca setelah muat ulang.";
        var rows = new org.json.JSONArray()
                .put(new JSONObject().put("Aa", "Aa").put("BB", "BB").put("description", repeated))
                .put(new JSONObject().put("Aa", "BB").put("BB", "Aa").put("description", repeated));
        state.setRuntimeState(new JSONObject().put("qaRows", rows));
        SaveManager manager = SaveManager.forDirectory(Files.createTempDirectory("qa-string-cache-").toFile());
        manager.save(state);
        var loaded = manager.load();
        assertTrue(loaded.getMessage(), loaded.isSuccess());
        assertEquals(state.toJsonString(), loaded.getState().toJsonString());
    }

    @Test public void streamedLedgerRetainsCanonicalBytesEscapingAndFullTimestamp() throws Exception {
        var ledger = new EconomyLedger();
        var player = new Account("player", "QA", AccountType.PERSONAL, null);
        var entry = ledger.recordMutation("QA-\"request\"", player, LedgerEntryType.DEPOSIT,
                new Money(new java.math.BigDecimal("10.50"), Currency.USD), true, Long.MAX_VALUE,
                "Baris\n\"kutip\" \\ tab\t 🧾");
        var state = SaveState.capture(GameMode.INTERNAL_MARKET,
                new GameClock(LocalDate.of(2026, 10, 19), LocalTime.NOON), List.of(player), ledger);
        String json = state.toJsonString();
        String expected = "[{\"accountId\":\"player\",\"amount\":\"10.50\",\"balanceAfter\":\"10.50\",\"currency\":\"USD\",\"description\":"
                + JSONObject.quote(entry.getDescription()) + ",\"id\":" + JSONObject.quote(entry.getId())
                + ",\"isCredit\":true,\"requestId\":" + JSONObject.quote(entry.getRequestId())
                + ",\"timestamp\":9223372036854775807,\"type\":\"DEPOSIT\"}]";
        assertEquals(expected, json.substring(json.lastIndexOf(",\"ledger\":") + 10, json.length() - 1));
        assertEquals(json, SaveState.fromJsonString(json).toJsonString());
    }

    @Test public void numericSerializationIsStableAcrossJsonNumberTypes() throws Exception {
        var state = SaveState.capture(GameMode.INTERNAL_MARKET,
                new GameClock(LocalDate.of(2026, 10, 19), LocalTime.NOON),
                List.of(new Account("player", "QA", AccountType.PERSONAL, null)), new EconomyLedger());
        state.setRuntimeState(new JSONObject().put("small", -6.84756681E-4).put("whole", 1.0)
                .put("large", 1.0E20).put("negativeZero", -0.0));
        String first = state.toJsonString();
        assertEquals(first, SaveState.fromJsonString(first).toJsonString());
        var manager = SaveManager.forDirectory(Files.createTempDirectory("qr-number-roundtrip-").toFile());
        manager.save(state);
        assertEquals(first, manager.load().getState().toJsonString());
    }

    @Test public void diskRowsAreReusedOnlyWhenAllPersistedFieldsMatch() throws Exception {
        var ledger = new EconomyLedger();
        var account = new Account("player", "QA", AccountType.PERSONAL, null);
        var original = ledger.recordMutation("deposit", account, LedgerEntryType.DEPOSIT, Money.of(10, Currency.IDR), true, 1, "Setoran");
        var state = SaveState.capture(GameMode.INTERNAL_MARKET,
                new GameClock(LocalDate.of(2026, 10, 19), LocalTime.NOON), List.of(account), ledger);
        var manager = SaveManager.forDirectory(Files.createTempDirectory("qa-ledger-reuse-").toFile());
        manager.save(state);
        assertSame(original, manager.load(ledger.getEntries()).getState().getLedgerEntries().get(0));
        var file = manager.getSaveFile().toPath();
        Files.writeString(file, Files.readString(file).replace("\"description\":\"Setoran\"", "\"description\":\"Koreksi\""));
        var loaded = manager.load(ledger.getEntries()).getState().getLedgerEntries().get(0);
        assertNotSame(original, loaded);
        assertEquals("Koreksi", loaded.getDescription());
    }

    @Test public void objectKeyOrderDoesNotChangeSaveBytes() throws Exception {
        var state = SaveState.capture(GameMode.INTERNAL_MARKET,
                new GameClock(LocalDate.of(2026, 10, 19), LocalTime.NOON),
                List.of(new Account("player", "QA", AccountType.PERSONAL, null)), new EconomyLedger());
        state.setRuntimeState(new JSONObject().put("Aa", 1).put("BB", 2));
        String first = state.toJsonString();
        state.setRuntimeState(new JSONObject().put("BB", 2).put("Aa", 1));
        assertEquals(first, state.toJsonString());
    }

    @Test public void validationDoesNotRewriteSavedIndexValues() throws Exception {
        var manager = SaveManager.forDirectory(Files.createTempDirectory("qr-index-validation-").toFile());
        var catalog = com.tradingglobal3d.core.market.InstrumentCatalog.fromJsonString(
                Files.readString(java.nio.file.Path.of("src/main/assets/data/market_universe.json")));
        var facade = new com.tradingglobal3d.core.facade.TradingFacade(manager);
        facade.setCatalog(catalog);
        facade.initializeNewGame(GameMode.INTERNAL_MARKET, new java.math.BigDecimal("50000000"));
        catalog.getById("IDX:BBCA").updatePrice(Money.of(11000, Currency.IDR), 1000);
        facade.save();
        String bytes = Files.readString(manager.getSaveFile().toPath());
        var original = new JSONObject(bytes).getJSONObject("runtimeState").getJSONObject("catalog").getJSONArray("indices");
        var validated = manager.readValidatedState(bytes).getRuntimeState().getJSONObject("catalog").getJSONArray("indices");
        assertEquals("Validation must preserve the candidate bytes used by migration readback", original.toString(), validated.toString());
    }

    @Test public void oldFileMigratesInMemoryAndKeepsCareerBoundaryAndPrimaryBytes() throws Exception {
        var directory = Files.createTempDirectory("su-stream-legacy-");
        var manager = SaveManager.forDirectory(directory.toFile());
        var npc = new Account("ACC-LEAGUE-NPC-01", "NPC", AccountType.FIRM, null);
        var player = new Account("player", "Pemain", AccountType.PERSONAL, null);
        var ledger = new EconomyLedger();
        ledger.recordMutation("initial", npc, LedgerEntryType.INITIAL_CAPITAL, Money.of(1000, Currency.IDR), true, 1, "Modal");
        for (int i = 0; i < 30; i++)
            ledger.recordMutation("SELL-FEE-" + i, npc, LedgerEntryType.TRANSACTION_FEE, Money.of(1, Currency.IDR), false, i + 2, "Biaya \"transaksi\" 🧾");
        int oldIndex = 16;
        ledger.recordMutation("salary", player, LedgerEntryType.SALARY, Money.of(10, Currency.IDR), true, 40, "Gaji");
        var original = SaveState.capture(GameMode.INTERNAL_MARKET,
                new GameClock(LocalDate.of(2026, 10, 19), LocalTime.NOON), List.of(npc, player), ledger);
        original.setRuntimeState(new JSONObject().put("career", new JSONObject().put("ledgerIndex", oldIndex)));
        byte[] before = original.toJsonString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
        Files.write(manager.getSaveFile().toPath(), before);
        var loaded = manager.load();
        assertTrue(loaded.getMessage(), loaded.isSuccess());
        var migrated = loaded.getState();
        assertEquals(SaveState.COMPACTED_SCHEMA_VERSION, migrated.getSchemaVersion());
        assertArrayEquals(before, Files.readAllBytes(manager.getSaveFile().toPath()));
        assertFalse(manager.getBackupFile().exists());
        // Only the initial-capital row precedes this boundary after the old internal fees are summarized.
        assertEquals(1, migrated.getRuntimeState().getJSONObject("career").getInt("ledgerIndex"));
        assertEquals("salary", migrated.getLedgerEntries().get(migrated.getLedgerEntries().size() - 1).getRequestId());
        var restored = new EconomyLedger();
        restored.restoreEntries(migrated.getLedgerEntries());
        restored.restoreNpcSummary(migrated.getRuntimeState().getJSONObject("npcLedgerSummary"), java.util.Set.of(npc.getId()));
        assertEquals(ledger.getEntryCount(), restored.getEntryCount());
        assertTrue(restored.reconcile(npc, Currency.IDR));
        assertTrue(restored.reconcile(player, Currency.IDR));
        manager.save(migrated);
        assertArrayEquals(before, Files.readAllBytes(manager.getBackupFile().toPath()));
        assertEquals(SaveState.COMPACTED_SCHEMA_VERSION, manager.load().getState().getSchemaVersion());
    }

    @Test public void malformedOrDuplicateRootCannotBecomeAnAcceptedSave() throws Exception {
        for (String contents : List.of("{\"schemaVersion\":2,\"schemaVersion\":2,\"ledger\":[]}",
                "{\"ledger\":[null]}", "{\"ledger\":{}}", "{\"ledger\":[]}{}", "{\"ledger\":[]}x")) {
            var manager = SaveManager.forDirectory(Files.createTempDirectory("su-stream-invalid-").toFile());
            Files.writeString(manager.getSaveFile().toPath(), contents);
            assertFalse(contents, manager.load().isSuccess());
            assertEquals(contents, Files.readString(manager.getSaveFile().toPath()));
        }
    }
}
