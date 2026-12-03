package com.tradingglobal3d.core;

import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.model.*;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.storage.SaveManager;
import org.json.*;
import org.junit.*;
import org.junit.rules.TemporaryFolder;
import java.nio.file.*;
import java.math.BigDecimal;
import static org.junit.Assert.*;

public class IssuerOwnershipSnapshotTest {
    @Rule public TemporaryFolder temp = new TemporaryFolder();
    private TradingFacade game() throws Exception {
        TradingFacade g=new TradingFacade(SaveManager.forDirectory(temp.newFolder()));
        g.setCatalog(InstrumentCatalog.fromJsonString(new String(Files.readAllBytes(Paths.get("src/main/assets/data/market_universe.json")),java.nio.charset.StandardCharsets.UTF_8)));
        g.setRealTimeClock(java.time.Clock.fixed(java.time.Instant.ofEpochMilli(1792756800000L),java.time.ZoneOffset.UTC));
        assertTrue(g.startOrResume());return g;
    }
    @Test public void zeroPlayerSharesStillShowsRecordedWorldOwnersWithoutInventingPublic() throws Exception {
        TradingFacade g=game();
        java.lang.reflect.Method method=TradingFacade.class.getMethod("getIssuerOwnership",String.class);
        JSONObject snapshot=(JSONObject)method.invoke(g,"IDX:BBCA");
        assertEquals("PARTIAL",snapshot.getString("coverage"));
        assertTrue(snapshot.getJSONArray("holders").length()>0);
        long sum=0;
        long belowDisclosure = 0;
        for(int i=0;i<snapshot.getJSONArray("holders").length();i++){
            JSONObject h=snapshot.getJSONArray("holders").getJSONObject(i);
            assertFalse(h.getBoolean("isPersonalPlayer"));
            assertNotEquals("Publik",h.getString("name"));
            Account account=g.getAccount(h.getString("holderId"));assertNotNull(account);
            assertEquals(account.getPosition("IDX:BBCA").getQuantity(),h.getLong("quantity"));sum+=h.getLong("quantity");
            if (!h.getBoolean("meetsDisclosureThreshold")) belowDisclosure += h.getLong("quantity");
        }
        assertEquals(sum,snapshot.getLong("mappedShares"));assertTrue(sum<snapshot.getLong("sharesOutstanding"));
        assertEquals(snapshot.getLong("sharesOutstanding")-sum,snapshot.getLong("unmappedShares"));
        assertTrue(belowDisclosure > 0);
        assertEquals(belowDisclosure, snapshot.getLong("recordedBelowDisclosureShares"));
        Position retail = g.getAccount("ACC-NPC-RETAIL-01").getPosition("IDX:BBCA");
        assertEquals(retail == null ? 0 : retail.getQuantity(), snapshot.getLong("recordedRetailShares"));
    }
    @Test public void reservationsDoNotCreateASecondOwnerAndShortDoesNotAddPositiveSupply() throws Exception {
        TradingFacade g=game();
        g.getPersonalAccount().addPosition(new Position("BBCA","IDX",Currency.IDR,500,new BigDecimal("9000"),new BigDecimal("9000")));
        java.lang.reflect.Method method=TradingFacade.class.getMethod("getIssuerOwnership",String.class);
        JSONObject snapshot=(JSONObject)method.invoke(g,"IDX:BBCA");
        int player=0;for(int i=0;i<snapshot.getJSONArray("holders").length();i++){
            JSONObject h=snapshot.getJSONArray("holders").getJSONObject(i);
            if(h.getBoolean("isPersonalPlayer")){player++;assertEquals(500,h.getLong("quantity"));assertTrue(h.getDouble("percent")>0);}
        }assertEquals(1,player);
        assertEquals(500, snapshot.getLong("personalShares"));
        assertTrue(snapshot.isNull("personalRank"));
    }

    @Test public void shareholderProposalUsesExactPersonalThresholdAndRetainsRecordedVotes() throws Exception {
        TradingFacade g = game();
        var issuer = g.getCatalog().getById("IDX:BBCA");
        String id = issuer.getId();
        long outstanding = issuer.getSharesOutstanding();
        long agendaMinimum = (outstanding + 19) / 20;
        long extraordinaryMinimum = (outstanding + 3) / 4;
        long half = outstanding / 2;
        BigDecimal price = issuer.getCurrentPrice().getAmount();
        Position personal = new Position("BBCA", "IDX", Currency.IDR, agendaMinimum - 1, price, price);
        g.getPersonalAccount().addPosition(personal);
        assertEquals(1, g.getIssuerOwnership(id).getJSONObject("rights").getLong("agendaShortfall"));
        assertThrows(IllegalStateException.class,
                () -> g.submitShareholderProposal(id, "AGENDA", "PS05-1", "Usulan", "Bahas kebijakan emiten"));
        personal.addBuy(1, price);
        JSONObject receipt = g.submitShareholderProposal(id, "AGENDA", "PS05-1", "Usulan", "Bahas kebijakan emiten");
        var agenda = g.getCorporateService().getAgenda(receipt.getString("id"));
        assertEquals(g.getClock().getCurrentDate().plusDays(1), agenda.getRecordingDate());
        agenda.captureEntitlements(java.util.List.of(g.getPersonalAccount()));
        personal.addSell(1, price);
        assertEquals(agendaMinimum, agenda.getEntitledShares(g.getPersonalAccount().getId()));
        assertEquals(1, g.getIssuerOwnership(id).getJSONObject("rights").getLong("agendaShortfall"));
        assertEquals(receipt.toString(),
                g.submitShareholderProposal(id, "AGENDA", "PS05-1", "Usulan", "Bahas kebijakan emiten").toString());
        personal.addBuy(extraordinaryMinimum - personal.getQuantity() - 1, price);
        assertEquals(1, g.getIssuerOwnership(id).getJSONObject("rights").getLong("extraordinaryShortfall"));
        assertThrows(IllegalStateException.class,
                () -> g.submitShareholderProposal(id, "EXTRAORDINARY", "PS05-2", "Rapat", "Bahas perubahan kebijakan"));
        personal.addBuy(1, price);
        assertTrue(g.submitShareholderProposal(id, "EXTRAORDINARY", "PS05-2", "Rapat", "Bahas perubahan kebijakan").getBoolean("success"));
        personal.addBuy(half - personal.getQuantity(), price);
        assertEquals(1, g.getIssuerOwnership(id).getJSONObject("rights").getLong("controlShortfall"));
        personal.addBuy(1, price);
        assertEquals(0, g.getIssuerOwnership(id).getJSONObject("rights").getLong("controlShortfall"));
        assertTrue(g.load());
        var restored = g.getCorporateService().getAgenda(receipt.getString("id"));
        assertEquals(id, restored.getInstrumentId());
        assertEquals(agendaMinimum, restored.getEntitledShares(g.getPersonalAccount().getId()));
    }

    @Test public void disclosureThresholdUsesExactSharesBeforePercentRounding() throws Exception {
        TradingFacade g = game();
        com.tradingglobal3d.core.market.Instrument old = g.getCatalog().getById("IDX:BBCA");
        g.getCatalog().registerInstrument(new com.tradingglobal3d.core.market.Instrument(old.getId(), old.getTicker(), old.getName(),
                old.getExchange(), old.getSector(), old.getCurrency(), old.getLotSize(), 100_000_000_001L, true, old.getCurrentPrice()));
        g.getPersonalAccount().addPosition(new Position("BBCA", "IDX", Currency.IDR, 1_000_000_000L,
                old.getCurrentPrice().getAmount(), old.getCurrentPrice().getAmount()));
        JSONArray holders = g.getIssuerOwnership("IDX:BBCA").getJSONArray("holders");
        for (int i = 0; i < holders.length(); i++) {
            JSONObject holder = holders.getJSONObject(i);
            if (holder.getBoolean("isPersonalPlayer")) {
                assertEquals(1.0, holder.getDouble("percent"), 0.0);
                assertFalse(holder.getBoolean("meetsDisclosureThreshold"));
                String accountId = g.getPersonalAccount().getId();
                assertThrows(IllegalArgumentException.class, () -> g.getIssuerHolderProfile("IDX:BBCA", accountId));
                g.getPersonalAccount().getPosition("IDX:BBCA").addBuy(1, old.getCurrentPrice().getAmount());
                JSONObject profile = g.getIssuerHolderProfile("IDX:BBCA", accountId);
                assertEquals(1_000_000_001L, profile.getLong("shares"));
                assertEquals("IDX:BBCA", profile.getJSONArray("positions").getJSONObject(0).getString("instrumentId"));
                assertEquals(1, profile.getJSONArray("sectorCounts").getJSONObject(0).getInt("positions"));
                var other = g.getCatalog().getById("IDX:BMRI");
                g.getMarketEngine().getOrCreateBook(other).recordFill(new com.tradingglobal3d.core.trading.TradeFill(
                        "QA-PROFILE-FILL", "QA-BUY", "QA-SELL", accountId, "ACC-NPC-MM-01",
                        other.getId(), other.getCurrentPrice(), 100, g.getGameTimestamp()));
                JSONObject updated = g.getIssuerHolderProfile("IDX:BBCA", accountId);
                JSONObject recent = updated.getJSONArray("recentTrades").getJSONObject(0);
                assertEquals(other.getId(), recent.getString("instrumentId"));
                assertEquals(100, recent.getLong("shareDelta"));
                assertEquals(1, updated.getJSONArray("sectorCounts").getJSONObject(0).getInt("purchaseFills"));
                return;
            }
        }
        fail("Posisi akun pribadi tidak tercatat");
    }

    @Test public void shortObligationIsReportedWithoutCreatingAnAdditionalHolder() throws Exception {
        TradingFacade g = game();
        GameTestSupport.unlockManager(g);
        JSONObject before = g.getIssuerOwnership("IDX:BBCA");
        g.openShortPosition("BBCA", 100);
        JSONObject during = g.getIssuerOwnership("IDX:BBCA");
        assertEquals(100, during.getLong("recordedShortShares"));
        assertEquals(before.getLong("mappedShares") - 100, during.getLong("mappedShares"));
        assertEquals(before.getJSONArray("holders").length(), during.getJSONArray("holders").length());
        assertEquals("PARTIAL", during.getString("coverage"));
        g.closeShortPosition("BBCA", 100);
        assertEquals(before.getLong("mappedShares"), g.getIssuerOwnership("IDX:BBCA").getLong("mappedShares"));
        assertTrue(g.reconcileAll());
    }

    @Test public void invalidDenominatorReturnsUnknownWithoutInventedPercent() throws Exception {
        TradingFacade g = game();
        for (long supply : new long[]{0, -1}) {
            com.tradingglobal3d.core.market.Instrument original = g.getCatalog().getById("IDX:BBCA");
            g.getCatalog().registerInstrument(new com.tradingglobal3d.core.market.Instrument(original.getId(), original.getTicker(), original.getName(),
                    original.getExchange(), original.getSector(), original.getCurrency(), original.getLotSize(), supply, original.isActiveTrading(), original.getCurrentPrice()));
            JSONObject snapshot = g.getIssuerOwnership("IDX:BBCA");
            assertEquals("UNKNOWN", snapshot.getString("coverage"));
            assertEquals("INVALID", snapshot.getString("denominatorStatus"));
            assertTrue(snapshot.isNull("unmappedShares"));
            JSONArray holders = snapshot.getJSONArray("holders");
            assertTrue(holders.length() > 0);
            for (int i = 0; i < holders.length(); i++) assertTrue(holders.getJSONObject(i).isNull("percent"));
        }
    }

    @Test public void multipleHoldersConservationAndClientSeparation() throws Exception {
        TradingFacade g = game();
        Account personal = g.getPersonalAccount();
        personal.addPosition(new Position("BBCA", "IDX", Currency.IDR, 300, new BigDecimal("9000"), new BigDecimal("9000")));

        // Tambah akun klien terpisah
        Account client = new Account("ACC-CLIENT-001", "Klien Prioritas", AccountType.CLIENT, "MANDATE-01");
        client.addPosition(new Position("BBCA", "IDX", Currency.IDR, 200, new BigDecimal("9100"), new BigDecimal("9100")));
        g.registerAccount(client);

        JSONObject snapshot = g.getIssuerOwnership("IDX:BBCA");
        JSONArray holders = snapshot.getJSONArray("holders");
        long totalSum = 0;
        boolean foundPersonal = false;
        boolean foundClient = false;

        for (int i = 0; i < holders.length(); i++) {
            JSONObject h = holders.getJSONObject(i);
            totalSum += h.getLong("quantity");
            if (h.getBoolean("isPersonalPlayer")) {
                assertEquals(300, h.getLong("quantity"));
                assertFalse(h.getBoolean("isClientAccount"));
                foundPersonal = true;
            } else if (h.getBoolean("isClientAccount")) {
                assertEquals(200, h.getLong("quantity"));
                assertFalse(h.getBoolean("isPersonalPlayer"));
                foundClient = true;
            }
        }
        assertTrue("Akun personal harus ditemukan terpisah", foundPersonal);
        assertTrue("Akun klien harus ditemukan terpisah", foundClient);
        assertEquals(totalSum, snapshot.getLong("mappedShares"));
    }

    @Test public void tradeFillTransfersSharesConservingTotalMappedShares() throws Exception {
        TradingFacade g = game();
        Account buyer = g.getPersonalAccount();
        Account seller = g.getAccount("ACC-NPC-MM-01");
        assertNotNull(seller);

        JSONObject before = g.getIssuerOwnership("IDX:BBCA");
        long mappedBefore = before.getLong("mappedShares");

        g.getClock().advanceGameSeconds(1800); // 09:00 WIB bursa buka
        g.generateNpcLiquidity();
        com.tradingglobal3d.core.market.Instrument instrument = g.getCatalog().getById("IDX:BBCA");
        BigDecimal ask = g.getMarketEngine().getBook(instrument.getId()).getAskLevels(1).get(0).price;
        long transferQty = 200;
        com.tradingglobal3d.core.trading.Order buy = com.tradingglobal3d.core.trading.Order.createLimit("OWN-FILL", instrument.getId(), buyer.getId(),
                com.tradingglobal3d.core.trading.OrderSide.BUY, new Money(ask, Currency.IDR), transferQty, g.getClock().getGameTimestamp());
        assertTrue(g.submitOrder(buy).isSuccess);
        assertEquals(com.tradingglobal3d.core.trading.OrderStatus.FILLED, buy.getStatus());
        assertEquals(transferQty, buyer.getPosition(instrument.getId()).getQuantity());
        assertTrue(g.reconcileAll());

        JSONObject after = g.getIssuerOwnership("IDX:BBCA");
        long mappedAfter = after.getLong("mappedShares");
        assertEquals("Total lembar saham terpetakan harus terkonservasi", mappedBefore, mappedAfter);
        JSONObject history = g.getIssuerOwnershipHistory("IDX:BBCA");
        JSONArray changes = history.getJSONArray("changes");
        assertEquals(1, changes.length());
        assertEquals(transferQty, changes.getJSONObject(0).getLong("shares"));
        assertEquals(buyer.getName(), changes.getJSONObject(0).getString("buyer"));
        assertEquals(g.getGameTimestamp(), changes.getJSONObject(0).getLong("timestamp"));
        g.save();
        assertTrue(g.load());
        assertEquals(changes.toString(), g.getIssuerOwnershipHistory("IDX:BBCA").getJSONArray("changes").toString());
    }

    @Test public void zeroOrClosedPositionNotAddedToHolders() throws Exception {
        TradingFacade g = game();
        Account closedAcc = new Account("ACC-CLOSED-001", "Closed Trader", AccountType.PERSONAL, null);
        Position pos = new Position("BBCA", "IDX", Currency.IDR, 200, new BigDecimal("9000"), new BigDecimal("9000"));
        pos.addSell(200, new BigDecimal("9200"));
        assertEquals(0, pos.getQuantity());
        closedAcc.addPosition(pos);
        g.registerAccount(closedAcc);

        JSONObject snapshot = g.getIssuerOwnership("IDX:BBCA");
        for (int i = 0; i < snapshot.getJSONArray("holders").length(); i++) {
            assertNotEquals("ACC-CLOSED-001", snapshot.getJSONArray("holders").getJSONObject(i).getString("holderId"));
        }
    }

    @Test public void ownershipPurchasePreviewUsesCurrentLotSizeAndLeavesHoldingsUntouched() throws Exception {
        TradingFacade g = game();
        var instrument = g.getCatalog().getById("IDX:BBCA");
        int entries = g.getLedger().getEntryCount();
        JSONObject estimate = g.previewIssuerOwnershipPurchase(instrument.getId(), 3);
        assertEquals(3L * instrument.getLotSize(), estimate.getLong("addedShares"));
        BigDecimal nominal = instrument.getCurrentPrice().getAmount().multiply(BigDecimal.valueOf(estimate.getLong("addedShares")));
        assertEquals(0, new BigDecimal(estimate.get("estimatedCost").toString())
                .compareTo(nominal.add(new BigDecimal(estimate.get("estimatedFee").toString()))));
        assertThrows(IllegalArgumentException.class, () -> g.previewIssuerOwnershipPurchase(instrument.getId(), 0));
        assertThrows(IllegalArgumentException.class, () -> g.previewIssuerOwnershipPurchase(instrument.getId(), Long.MAX_VALUE));
        assertEquals(0, g.getIssuerOwnership(instrument.getId()).getLong("personalShares"));
        assertEquals(entries, g.getLedger().getEntryCount());
    }

    @Test public void pendingSellAndCancellationDoNotTransferOwnership() throws Exception {
        TradingFacade g = game();
        Account personal = g.getPersonalAccount();
        personal.addPosition(new Position("BBCA", "IDX", Currency.IDR, 200, new BigDecimal("9000"), new BigDecimal("10000")));
        JSONObject before = g.getIssuerOwnership("IDX:BBCA");
        com.tradingglobal3d.core.trading.Order sell = com.tradingglobal3d.core.trading.Order.createLimit("OWN-RESERVE", "IDX:BBCA", personal.getId(),
                com.tradingglobal3d.core.trading.OrderSide.SELL, Money.of(50000, Currency.IDR), 100, g.getClock().getGameTimestamp());
        assertTrue(g.submitOrder(sell).isSuccess);
        assertEquals(100, g.getCommittedShares(personal.getId(), "IDX:BBCA"));
        assertEquals(before.toString(), g.getIssuerOwnership("IDX:BBCA").toString());
        assertTrue(g.cancelOrder(sell));
        assertEquals(0, g.getCommittedShares(personal.getId(), "IDX:BBCA"));
        assertEquals(before.toString(), g.getIssuerOwnership("IDX:BBCA").toString());
    }

    @Test public void overmappedSupplyIsNotClampedAndHolderIdsRemainUnique() throws Exception {
        TradingFacade g = game();
        com.tradingglobal3d.core.market.Instrument original = g.getCatalog().getById("IDX:BBCA");
        g.getCatalog().registerInstrument(new com.tradingglobal3d.core.market.Instrument(original.getId(), original.getTicker(), original.getName(),
                original.getExchange(), original.getSector(), original.getCurrency(), original.getLotSize(), 3, true, original.getCurrentPrice()));
        JSONObject snapshot = g.getIssuerOwnership("IDX:BBCA");
        assertEquals("INCONSISTENT", snapshot.getString("coverage"));
        java.util.Set<String> ids = new java.util.HashSet<>();
        boolean over100 = false;
        for (int i = 0; i < snapshot.getJSONArray("holders").length(); i++) {
            JSONObject holder = snapshot.getJSONArray("holders").getJSONObject(i);
            assertTrue(ids.add(holder.getString("holderId")));
            BigDecimal expected = BigDecimal.valueOf(holder.getLong("quantity")).multiply(BigDecimal.valueOf(100)).divide(BigDecimal.valueOf(3), 8, java.math.RoundingMode.HALF_UP);
            assertEquals(0, expected.compareTo(new BigDecimal(holder.get("percent").toString())));
            over100 |= holder.getDouble("percent") > 100;
        }
        assertTrue(over100);
        assertFalse(snapshot.getBoolean("registryComplete"));
    }

    @Test public void splitUpdatesDynamicSupplyAndPreservesMarketCapitalizationAfterRestore() throws Exception {
        TradingFacade g = game();
        g.getPersonalAccount().addPosition(new Position("BBCA", "IDX", Currency.IDR, 100,
                new BigDecimal("9000"), new BigDecimal("9000")));
        JSONObject state = g.getCorporateService().exportState();
        java.time.LocalDate date = g.getClock().getCurrentDate();
        state.getJSONArray("corporateActions").put(new JSONObject().put("id", "QA-SPLIT").put("ticker", "BBCA")
                .put("type", "STOCK_SPLIT").put("valueOrRatio", "2").put("currency", "IDR")
                .put("recordingDate", date.toString()).put("executionDate", date.toString()).put("isExecuted", false));
        g.getCorporateService().restoreState(state);
        com.tradingglobal3d.core.corporate.CorporateAction split = g.getCorporateService().getCorporateActions().stream().filter(action -> action.getId().equals("QA-SPLIT")).findFirst().get();
        JSONObject before = g.getIssuerOwnership("IDX:BBCA");
        Money capBefore = g.getCatalog().getById("IDX:BBCA").getMarketCap();
        double indexBefore = g.getCatalog().getIndex("IDX:COMPOSITE").getCurrentValue();
        g.executeStockSplit(split);
        g.getCatalog().recalculateAllIndices();
        JSONObject after = g.getIssuerOwnership("IDX:BBCA");
        assertEquals(before.getLong("mappedShares") * 2, after.getLong("mappedShares"));
        assertEquals(before.getLong("sharesOutstanding") * 2, after.getLong("sharesOutstanding"));
        assertEquals("DYNAMIC", after.getString("denominatorStatus"));
        assertEquals("PARTIAL", after.getString("coverage"));
        assertEquals(capBefore, g.getCatalog().getById("IDX:BBCA").getMarketCap());
        assertEquals(indexBefore, g.getCatalog().getIndex("IDX:COMPOSITE").getCurrentValue(), 0.01);
        for (int i = 0; i < after.getJSONArray("holders").length(); i++)
            assertEquals(before.getJSONArray("holders").getJSONObject(i).get("percent"), after.getJSONArray("holders").getJSONObject(i).get("percent"));
        g.executeStockSplit(split);
        assertEquals(after.toString(), g.getIssuerOwnership("IDX:BBCA").toString());
        g.save(); assertTrue(g.load());
        assertEquals(after.toString(), g.getIssuerOwnership("IDX:BBCA").toString());
        var change = g.getCorporateService().getSplitChange("QA-SPLIT", g.getPersonalAccount().getId());
        assertEquals(100, change.before());
        assertEquals(200, change.after());
        assertEquals(Long.valueOf(g.getGameTimestamp()), change.timestamp());
        JSONArray history = g.getIssuerRightsHistory("IDX:BBCA").getJSONArray("history");
        assertEquals(1, history.length());
        assertEquals(100, history.getJSONObject(0).getLong("sharesBefore"));
        assertEquals(200, history.getJSONObject(0).getLong("sharesAfter"));
    }

    @Test public void rightsAndBuybackFollowSettledPositionsAndTreasuryWithoutDoubleCounting() throws Exception {
        TradingFacade g = game();
        Account personal = g.getPersonalAccount();
        personal.addPosition(new Position("BBCA", "IDX", Currency.IDR, 1000, new BigDecimal("9000"), new BigDecimal("10000")));
        personal.addPosition(new Position("BMRI", "IDX", Currency.IDR, 1000, new BigDecimal("7000"), new BigDecimal("7400")));
        java.util.Map<String, Account> accounts = new java.util.LinkedHashMap<>();
        for (Account account : g.getAllAccounts()) accounts.put(account.getId(), account);
        java.time.LocalDate base = g.getClock().getCurrentDate();
        g.getCorporateService().processDate(base.plusDays(3), accounts, g.getLedger(), g.getClock().getGameTimestamp());
        long bbcaBefore = g.getIssuerOwnership("IDX:BBCA").getLong("mappedShares");
        long bmriBefore = g.getIssuerOwnership("IDX:BMRI").getLong("mappedShares");
        long bbcaSupply = g.getCatalog().getById("IDX:BBCA").getSharesOutstanding();
        long bmriSupply = g.getCatalog().getById("IDX:BMRI").getSharesOutstanding();
        g.getCorporateService().participateOffer("RIGHTS-BBCA", personal, 100, "QA-RIGHTS", base.plusDays(3), g.getLedger(), g.getClock().getGameTimestamp());
        g.getCorporateService().participateOffer("BUYBACK-BMRI", personal, 100, "QA-BUYBACK", base.plusDays(3), g.getLedger(), g.getClock().getGameTimestamp());
        assertEquals(bmriBefore, g.getIssuerOwnership("IDX:BMRI").getLong("mappedShares"));
        g.getCorporateService().processDate(base.plusDays(7), accounts, g.getLedger(), g.getClock().getGameTimestamp());
        for (Account account : accounts.values()) if (g.getAccount(account.getId()) == null) g.registerAccount(account);
        assertEquals(bbcaBefore + 100, g.getIssuerOwnership("IDX:BBCA").getLong("mappedShares"));
        assertEquals(bbcaSupply + 100, g.getCatalog().getById("IDX:BBCA").getSharesOutstanding());
        assertEquals(bmriSupply - 100, g.getCatalog().getById("IDX:BMRI").getSharesOutstanding());
        assertEquals(bmriSupply, g.getCatalog().getById("IDX:BMRI").getIssuedShares());
        assertEquals("PARTIAL", g.getIssuerOwnership("IDX:BBCA").getString("coverage"));
        assertEquals("DYNAMIC", g.getIssuerOwnership("IDX:BBCA").getString("denominatorStatus"));
        assertEquals(bmriBefore - 100, g.getIssuerOwnership("IDX:BMRI").getLong("mappedShares"));
        assertEquals(100, g.getIssuerOwnership("IDX:BMRI").getLong("treasuryShares"));
        assertEquals(900, personal.getPosition("IDX:BMRI").getQuantity());
        assertEquals(100, g.getAccount("ACC-CORP-BUYBACK-BMRI").getPosition("IDX:BMRI").getQuantity());
        assertTrue(g.reconcileAll());
        JSONObject beforeRestore = g.getIssuerOwnership("IDX:BMRI");
        JSONObject rightsBeforeRestore = g.getIssuerRightsHistory("IDX:BBCA");
        JSONArray rightsHistory = rightsBeforeRestore.getJSONArray("history");
        assertEquals(1, rightsHistory.length());
        JSONObject exercise = rightsHistory.getJSONObject(0);
        assertEquals("RIGHTS_EXERCISED", exercise.getString("type"));
        assertEquals(100, exercise.getLong("shares"));
        assertEquals(840_000, exercise.getLong("amount"));
        JSONArray ownershipChanges = g.getIssuerOwnershipHistory("IDX:BBCA").getJSONArray("changes");
        assertEquals(1, ownershipChanges.length());
        assertEquals("RIGHTS_ISSUE", ownershipChanges.getJSONObject(0).getString("type"));
        assertEquals(100, ownershipChanges.getJSONObject(0).getLong("shareDelta"));
        g.save(); assertTrue(g.load());
        assertEquals(beforeRestore.toString(), g.getIssuerOwnership("IDX:BMRI").toString());
        assertEquals(rightsBeforeRestore.toString(), g.getIssuerRightsHistory("IDX:BBCA").toString());
    }

    @Test public void fundPoolAndManyAccountsAreRecordedOnceWithoutAttributingUnitsAsShares() throws Exception {
        TradingFacade g = game();
        com.tradingglobal3d.core.funds.MutualFund fund = g.getMutualFundManager().getFund("FUND-EQ-01");
        assertNotNull(fund);
        Account pool = g.getAccount(fund.getPoolAccountId());
        assertNotNull(pool);
        pool.addPosition(new Position("BBCA", "IDX", Currency.IDR, 500, new BigDecimal("9000"), new BigDecimal("10000")));
        fund.submitSubscription("QA-POOL-UNIT", g.getPersonalAccount(), Money.of(1000000, Currency.IDR), g.getLedger(), g.getClock().getGameTimestamp());
        java.util.Map<String, Account> accountMap = new java.util.LinkedHashMap<>();
        for (Account account : g.getAllAccounts()) accountMap.put(account.getId(), account);
        g.getMutualFundManager().processCutoff(accountMap, g.getLedger(), g.getClock().getCurrentDate().plusDays(1).atTime(16, 0).toInstant(java.time.ZoneOffset.ofHours(7)).toEpochMilli());
        assertTrue(fund.getUnits(g.getPersonalAccount().getId()).signum() > 0);
        for (int i = 0; i < 40; i++) {
            Account holder = new Account("QA-HOLDER-" + i, "Pemegang QA " + i, AccountType.FIRM, null);
            holder.addPosition(new Position("BBCA", "IDX", Currency.IDR, i + 1, new BigDecimal("9000"), new BigDecimal("10000")));
            g.registerAccount(holder);
        }
        JSONObject snapshot = g.getIssuerOwnership("IDX:BBCA");
        java.util.Set<String> ids = new java.util.HashSet<>();
        int pools = 0;
        long total = 0;
        for (int i = 0; i < snapshot.getJSONArray("holders").length(); i++) {
            JSONObject holder = snapshot.getJSONArray("holders").getJSONObject(i);
            assertTrue(ids.add(holder.getString("holderId")));
            assertFalse("Unit holders do not become direct equity holders", holder.getBoolean("isPersonalPlayer"));
            if (pool.getId().equals(holder.getString("holderId"))) { pools++; assertEquals(500, holder.getLong("quantity")); }
            total = Math.addExact(total, holder.getLong("quantity"));
        }
        assertEquals(1, pools);
        assertEquals(total, snapshot.getLong("mappedShares"));
        assertTrue(g.reconcileAll());
    }

    @Test public void saveAndRestorePreservesOwnershipSnapshot() throws Exception {
        java.io.File dir = temp.newFolder();
        TradingFacade g1 = new TradingFacade(SaveManager.forDirectory(dir));
        g1.setCatalog(InstrumentCatalog.fromJsonString(new String(Files.readAllBytes(Paths.get("src/main/assets/data/market_universe.json")), java.nio.charset.StandardCharsets.UTF_8)));
        g1.setRealTimeClock(java.time.Clock.fixed(java.time.Instant.ofEpochMilli(1792756800000L), java.time.ZoneOffset.UTC));
        assertTrue(g1.startOrResume());
        g1.getPersonalAccount().addPosition(new Position("BBCA", "IDX", Currency.IDR, 700, new BigDecimal("9000"), new BigDecimal("9000")));

        JSONObject before = g1.getIssuerOwnership("IDX:BBCA");
        g1.save();

        TradingFacade g2 = new TradingFacade(SaveManager.forDirectory(dir));
        g2.setCatalog(InstrumentCatalog.fromJsonString(new String(Files.readAllBytes(Paths.get("src/main/assets/data/market_universe.json")), java.nio.charset.StandardCharsets.UTF_8)));
        g2.setRealTimeClock(java.time.Clock.fixed(java.time.Instant.ofEpochMilli(1792756800000L), java.time.ZoneOffset.UTC));
        assertTrue(g2.startOrResume());

        JSONObject after = g2.getIssuerOwnership("IDX:BBCA");
        assertEquals(before.getLong("mappedShares"), after.getLong("mappedShares"));
        assertEquals(before.getLong("sharesOutstanding"), after.getLong("sharesOutstanding"));
        assertEquals(before.getJSONArray("holders").length(), after.getJSONArray("holders").length());
    }
}
