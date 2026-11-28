package com.tradingglobal3d.core;

import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.Instrument;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.model.GameMode;
import com.tradingglobal3d.core.storage.SaveManager;
import com.tradingglobal3d.mobile.TradingWebBridge;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import java.math.BigDecimal;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.List;
import java.util.HashMap;
import java.util.Map;
import static org.junit.Assert.*;

public class MarketActivityContinuityTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();

    @Test public void dailyBatchUpdatesPassiveHoldersAndFillsBuyerWithoutAPosition() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temporary.newFolder()));
        game.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(Paths.get("src/main/assets/data/market_universe.json"))));
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("50000000"));
        GameTestSupport.unlockIdxLevelFourForStressFixture(game);
        var instrument = game.getCatalog().getById("IDX:BBCA");
        var passive = game.getPersonalAccount();
        var holder = new com.tradingglobal3d.core.model.Position("BBCA", "IDX",
                com.tradingglobal3d.core.model.Currency.IDR, 100, new BigDecimal("10000"), new BigDecimal("10000"));
        passive.addPosition(holder);
        var buyer = new com.tradingglobal3d.core.model.Account("QA-NEW-BUYER", "QA", com.tradingglobal3d.core.model.AccountType.FIRM, null);
        game.registerAccount(buyer);
        game.deposit("QA-BUYER-FUND", buyer.getId(), com.tradingglobal3d.core.model.Money.of(10000000, com.tradingglobal3d.core.model.Currency.IDR), "QA");
        var bid = com.tradingglobal3d.core.trading.Order.createLimit("QA-RESTING-BUY", instrument.getId(), buyer.getId(),
                com.tradingglobal3d.core.trading.OrderSide.BUY, instrument.roundUpToIdxTick(instrument.getCurrentPrice().getAmount()
                        .add(instrument.getExchange().getTickSize(instrument.getCurrentPrice().getAmount()))), 100, game.getGameTimestamp());
        assertTrue(game.submitOrder(bid).isSuccess);
        assertNull(buyer.getPosition(instrument.getId()));
        game.getMarketEngine().completeDailyActivity(game.getGameTimestamp(), game.getCatalog(), game.getLedger(), game.getAccountsMap(), 5);
        assertEquals(com.tradingglobal3d.core.trading.OrderStatus.FILLED, bid.getStatus());
        assertEquals(100, buyer.getPosition(instrument.getId()).getQuantity());
        assertEquals(instrument.getCurrentPrice().getAmount(), holder.getCurrentPrice());
        assertEquals(instrument.getCurrentPrice().getAmount(), buyer.getPosition(instrument.getId()).getCurrentPrice());
        var replacement = holder.copy();
        passive.removePosition(instrument.getId());
        passive.addPosition(replacement);
        instrument.startNewTradingDay();
        game.getClock().advanceGameSeconds(86400);
        game.getMarketEngine().completeDailyActivity(game.getGameTimestamp(), game.getCatalog(), game.getLedger(), game.getAccountsMap(), 5);
        assertEquals("A subsequent daily batch retained a stale holder index", instrument.getCurrentPrice().getAmount(), replacement.getCurrentPrice());
    }

    @Test public void everyTradableIssuerTradesOnFirstScheduledNpcCycle() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temporary.newFolder()));
        game.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(Paths.get("src/main/assets/data/market_universe.json"))));
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("50000000"));
        game.getClock().advanceGameSeconds(15 * 60 - game.getClock().getCurrentTime().toSecondOfDay() % (15 * 60));
        game.generateNpcLiquidity();
        List<String> inactive = new ArrayList<>();
        for (Instrument instrument : game.getCatalog().getActiveUniverse()) {
            if (instrument.isTradable() && !game.getMarketEngine().isHalted(instrument.getId()) && instrument.getDayVolume() == 0)
                inactive.add(instrument.getId());
        }
        assertTrue("No trades on first NPC cycle: " + inactive, inactive.isEmpty());
        assertTrue(game.reconcileAll());
    }

    @Test public void priceStepperUsesNativeFractionsAcrossThresholds() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temporary.newFolder()));
        game.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(Paths.get("src/main/assets/data/market_universe.json"))));
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("50000000"));
        TradingWebBridge bridge = new TradingWebBridge(game);
        for (String[] entry : new String[][]{{"199","1","200"},{"200","-1","199"},{"500","-1","498"},
                {"2000","-1","1995"},{"5000","-1","4990"},{"10675","1","10700"},{"50","-1","50"}}) {
            JSONObject result = new JSONObject(bridge.getAdjacentOrderPrice("IDX:BBCA", entry[0], Integer.parseInt(entry[1])));
            assertTrue(result.toString(), result.getBoolean("success"));
            assertEquals(entry[2], result.getString("price"));
        }
        assertEquals("159.15", new JSONObject(bridge.getAdjacentOrderPrice("US:AAPL", "159.14", 1)).getString("price"));
        assertFalse(new JSONObject(bridge.getAdjacentOrderPrice("IDX:BBCA", "1E999999999", 1)).getBoolean("success"));
        assertFalse(new JSONObject(bridge.getAdjacentOrderPrice("IDX:BBCA", "100", 0)).getBoolean("success"));
        bridge.destroy();
    }

    @Test public void ordinaryNpcTurnoverStaysWithinThirtyPercentAcrossCompleteDays() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temporary.newFolder()));
        game.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(Paths.get("src/main/assets/data/market_universe.json"))));
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("50000000"));
        game.getClock().advanceGameSeconds(86400 - game.getClock().getCurrentTime().toSecondOfDay());
        Map<String, BigDecimal> previous = new HashMap<>();
        for (int day = 0; day < 3; day++) {
            for (Instrument instrument : game.getCatalog().getActiveUniverse()) instrument.startNewTradingDay();
            for (int cycle = 0; cycle < 96; cycle++) {
                game.getMarketEngine().tick(game.getClock(), game.getGameTimestamp(), game.getCatalog(), game.getLedger(), game.getAccountsMap(), null);
                game.getClock().advanceGameSeconds(cycle == 95 ? 899 : 900);
            }
            game.expireDayOrders();
            game.getMarketEngine().completeDailyActivity(game.getGameTimestamp(), game.getCatalog(), game.getLedger(), game.getAccountsMap(), 5);
            for (Instrument instrument : game.getCatalog().getActiveUniverse()) {
                if (!instrument.isTradable() || game.getMarketEngine().isHalted(instrument.getId())) continue;
                BigDecimal value = instrument.getDayTurnover();
                assertTrue("No daily trade: " + instrument.getId(), value.signum() > 0);
                BigDecimal prior = previous.put(instrument.getId(), value);
                if (prior != null) assertTrue("Unexplained turnover jump " + instrument.getId() + ": " + prior + " -> " + value,
                        value.subtract(prior).abs().compareTo(prior.multiply(new BigDecimal("0.30"))) <= 0);
            }
            assertTrue(game.reconcileAll());
            game.getClock().advanceGameSeconds(1);
        }
    }

    @Test public void playerBridgeCommitsFilledAndPendingOrdersBeforeAcknowledgement() throws Exception {
        java.io.File directory = temporary.newFolder();
        String catalog = Files.readString(Paths.get("src/main/assets/data/market_universe.json"));
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(directory));
        game.setCatalog(InstrumentCatalog.fromJsonString(catalog));
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("50000000"));
        GameTestSupport.unlockIdxLevelFourForStressFixture(game);
        game.generateNpcLiquidity();
        game.save();
        TradingWebBridge bridge = new TradingWebBridge(game);
        String buy = new JSONObject().put("requestId","QA-COMMIT-BUY").put("accountId",game.getPersonalAccount().getId())
                .put("instrumentId","IDX:BBCA").put("side","BUY").put("type","MARKET").put("quantity",100).toString();
        JSONObject result = new JSONObject(bridge.submitOrder(buy));
        assertEquals(result.toString(), "FILLED", result.optString("status"));
        BigDecimal cash = game.getPersonalAccount().getTotalCash(com.tradingglobal3d.core.model.Currency.IDR).getAmount();
        TradingFacade restored = new TradingFacade(SaveManager.forDirectory(directory));
        restored.setCatalog(InstrumentCatalog.fromJsonString(catalog));
        assertTrue(restored.load());
        assertNotNull("Acknowledged order missing from committed save", restored.getOrderManager().getOrderByRequest("QA-COMMIT-BUY"));
        assertEquals(100, restored.getPersonalAccount().getPosition("IDX:BBCA").getQuantity());
        assertEquals(cash, restored.getPersonalAccount().getTotalCash(com.tradingglobal3d.core.model.Currency.IDR).getAmount());
        TradingWebBridge reopenedBridge = new TradingWebBridge(restored);
        assertEquals("FILLED", new JSONObject(reopenedBridge.submitOrder(buy)).getString("status"));
        assertEquals(100, restored.getPersonalAccount().getPosition("IDX:BBCA").getQuantity());
        String pending = new JSONObject().put("requestId","QA-COMMIT-TRIGGER").put("accountId",restored.getPersonalAccount().getId())
                .put("instrumentId","IDX:BBCA").put("side","SELL").put("type","STOP_LOSS").put("quantity",100).put("triggerPrice","9500").toString();
        assertEquals("PENDING_TRIGGER", new JSONObject(reopenedBridge.submitOrder(pending)).getString("status"));
        assertTrue(restored.load());
        assertEquals(com.tradingglobal3d.core.trading.OrderStatus.PENDING_TRIGGER, restored.getOrderManager().getOrderByRequest("QA-COMMIT-TRIGGER").getStatus());
        assertTrue(restored.reconcileAll());
        bridge.destroy(); reopenedBridge.destroy();
    }
}
