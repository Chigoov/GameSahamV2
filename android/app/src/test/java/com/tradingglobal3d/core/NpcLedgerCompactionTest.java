package com.tradingglobal3d.core;

import com.tradingglobal3d.core.economy.EconomyLedger;
import com.tradingglobal3d.core.economy.LedgerEntryType;
import com.tradingglobal3d.core.model.Account;
import com.tradingglobal3d.core.model.AccountType;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.model.Money;
import org.junit.Test;

import java.util.List;
import java.util.Set;

import static org.junit.Assert.*;

public class NpcLedgerCompactionTest {
    @Test public void onlyProvenLargeNpcPairsAreSummarizedAndLegacySummaryKeepsItsTotals() throws Exception {
        var ledger = new EconomyLedger();
        var buyer = new Account("ACC-LEAGUE-NPC-01", "NPC buyer", AccountType.FIRM, null);
        var seller = new Account("ACC-LEAGUE-NPC-02", "NPC seller", AccountType.FIRM, null);
        var player = new Account("player", "Player", AccountType.PERSONAL, null);
        var npc = Set.of(buyer.getId(), seller.getId());
        var price = Money.of(500_000_000, Currency.IDR);
        ledger.recordMutation("capital", buyer, LedgerEntryType.INITIAL_CAPITAL, Money.of(2_000_000_000, Currency.IDR), true, 0, "Modal");
        var buy = ledger.recordMutation("BUY-FILL-A", buyer, LedgerEntryType.TRADE_BUY, price, false, 1, "Beli 100 BBCA");
        ledger.recordMutation("BUY-FEE-A", buyer, LedgerEntryType.TRANSACTION_FEE, Money.of(1, Currency.IDR), false, 1, "Biaya");
        var sell = ledger.recordMutation("SELL-FILL-A", seller, LedgerEntryType.TRADE_SELL, price, true, 1, "Jual 100 BBCA");
        ledger.recordMutation("SELL-FEE-A", seller, LedgerEntryType.TRANSACTION_FEE, Money.of(1, Currency.IDR), false, 1, "Biaya");
        var playerCounterparty = ledger.recordMutation("BUY-FILL-P", buyer, LedgerEntryType.TRADE_BUY, price, false, 2, "Beli 100 BBCA");
        ledger.recordMutation("BUY-FEE-P", buyer, LedgerEntryType.TRANSACTION_FEE, Money.of(1, Currency.IDR), false, 2, "Biaya");
        var playerFill = ledger.recordMutation("SELL-FILL-P", player, LedgerEntryType.TRADE_SELL, price, true, 2, "Jual 100 BBCA");
        for (int i = 0; i < 11; i++) {
            ledger.recordMutation("NPC-B-" + i, buyer, LedgerEntryType.DEPOSIT, Money.of(1, Currency.IDR), true, 3, "QA");
            ledger.recordMutation("NPC-S-" + i, seller, LedgerEntryType.DEPOSIT, Money.of(1, Currency.IDR), true, 3, "QA");
        }
        var recent = ledger.getEntriesForAccount(buyer.getId());
        recent = recent.subList(recent.size() - 10, recent.size());
        int count = ledger.getEntryCount();
        ledger.compactNpcTrades(npc);
        assertNull(ledger.getProcessedEntry(buy.getRequestId()));
        assertNull(ledger.getProcessedEntry(sell.getRequestId()));
        assertSame(playerCounterparty, ledger.getProcessedEntry(playerCounterparty.getRequestId()));
        assertSame(playerFill, ledger.getProcessedEntry(playerFill.getRequestId()));
        assertTrue(ledger.getEntriesForAccount(buyer.getId()).containsAll(recent));
        var restored = new EconomyLedger();
        restored.restoreEntries(ledger.getEntries());
        restored.restoreNpcSummary(ledger.exportNpcSummary(), npc);
        restored.compactNpcTrades(npc);
        assertEquals(count, restored.getEntryCount());
        assertTrue(restored.reconcile(buyer, Currency.IDR));
        assertTrue(restored.reconcile(seller, Currency.IDR));
        assertTrue(restored.reconcile(player, Currency.IDR));
    }

    @Test public void repeatedCompactionAndValidatedRestoreKeepTheSameRecentWindow() throws Exception {
        var ledger = new EconomyLedger();
        var npc = new Account("NPC", "NPC", AccountType.FIRM, null);
        var ids = Set.of(npc.getId());
        for (int i = 0; i < 40; i++) ledger.recordMutation("SELL-FILL-" + i, npc, LedgerEntryType.TRADE_SELL,
                Money.of(i == 0 ? 500_000_000 : 10, Currency.IDR), true, i, "QA");
        var full = ledger.getEntries();
        assertEquals(full.size(), ledger.getRetainedEntryCount());
        var suffix = ledger.getEntriesSince(20);
        assertEquals(full.subList(20, full.size()), suffix);
        suffix.clear();
        assertEquals("Suffix reads must not expose mutable ledger storage", full, ledger.getEntries());
        ledger.compactNpcTrades(ids);
        assertEquals(ledger.getEntries().size(), ledger.getRetainedEntryCount());
        assertTrue(ledger.getEntryCount() > ledger.getRetainedEntryCount());
        assertTrue(ledger.getEntriesSince(full.size()).isEmpty());
        var migrated = new EconomyLedger();
        migrated.restoreAndCompactValidatedEntries(full, ids);
        assertEquals(ledger.getEntries(), migrated.getEntries());
        assertEquals(ledger.exportNpcSummary().toString(), migrated.exportNpcSummary().toString());
        for (int i = 40; i < 60; i++) {
            ledger.recordMutation("SELL-FILL-" + i, npc, LedgerEntryType.TRADE_SELL, Money.of(10, Currency.IDR), true, i, "QA");
            ledger.compactNpcTrades(ids);
            assertEquals(11, ledger.getEntriesForAccount(npc.getId()).size());
            assertEquals(i + 1, ledger.getEntryCount());
            assertTrue(ledger.reconcile(npc, Currency.IDR));
        }
        var retained = ledger.getEntries();
        var summary = ledger.exportNpcSummary().toString();
        ledger.compactNpcTrades(ids);
        assertEquals(retained, ledger.getEntries());
        assertEquals(summary, ledger.exportNpcSummary().toString());
        ledger.clear();
        ledger.compactNpcTrades(ids);
        assertEquals(0, ledger.getEntryCount());
    }

    @Test
    public void compactionKeepsVisibleRowsAndReceiptsAndReconcilesAfterRestore() throws Exception {
        var ledger = new EconomyLedger();
        var npc = new Account("ACC-LEAGUE-NPC-01", "NPC", AccountType.FIRM, null);
        var player = new Account("player", "Player", AccountType.PERSONAL, null);
        var npcIds = Set.of(npc.getId());
        var large = ledger.recordMutation("SELL-FILL-1", npc, LedgerEntryType.TRADE_SELL,
                Money.of(500_000_000, Currency.IDR), true, 1, "Visible at the threshold");
        var receipt = ledger.recordMutation("IPO-PAY-receipt", npc, LedgerEntryType.TRADE_BUY,
                Money.of(1_000, Currency.IDR), false, 2, "IPO");
        var personal = ledger.recordMutation("SELL-FILL-3", player, LedgerEntryType.TRADE_SELL,
                Money.of(10, Currency.IDR), true, 3, "Player fill");
        for (int i = 4; i <= 25; i++) {
            ledger.recordMutation("SELL-FEE-" + i, npc, LedgerEntryType.TRANSACTION_FEE,
                    Money.of(10, Currency.IDR), false, i, "NPC fee");
        }
        var before = ledger.getEntriesForAccount(npc.getId());
        var recent = List.copyOf(before.subList(before.size() - 10, before.size()));
        int logicalCount = ledger.getEntryCount();

        ledger.compactNpcTrades(npcIds);
        var retained = ledger.getEntriesForAccount(npc.getId());
        assertEquals(12, retained.size());
        assertEquals(recent, retained.subList(2, 12));
        assertSame(large, retained.get(0));
        assertSame(receipt, ledger.getProcessedEntry(receipt.getRequestId()));
        assertSame(personal, ledger.getProcessedEntry(personal.getRequestId()));
        assertEquals(logicalCount, ledger.getEntryCount());
        assertTrue(ledger.reconcile(npc, Currency.IDR));
        assertTrue(ledger.reconcile(player, Currency.IDR));
        assertNull(ledger.getProcessedEntry("SELL-FEE-4"));

        var reopened = new EconomyLedger();
        reopened.restoreEntries(ledger.getEntries());
        reopened.restoreNpcSummary(ledger.exportNpcSummary(), npcIds);
        reopened.compactNpcTrades(npcIds);
        assertEquals(logicalCount, reopened.getEntryCount());
        assertEquals(ledger.getEntries(), reopened.getEntries());
        assertTrue(reopened.reconcile(npc, Currency.IDR));
        assertTrue(reopened.reconcile(player, Currency.IDR));
    }
}
