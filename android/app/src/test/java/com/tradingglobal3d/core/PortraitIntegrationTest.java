package com.tradingglobal3d.core;

import com.tradingglobal3d.core.corporate.CorporateActionService;
import com.tradingglobal3d.core.corporate.IpoOffering;
import com.tradingglobal3d.core.corporate.IpoSubscription;
import com.tradingglobal3d.core.economy.EconomyLedger;
import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.loans.InstallmentLoanManager;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.model.Account;
import com.tradingglobal3d.core.model.AccountType;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.model.GameMode;
import com.tradingglobal3d.core.model.Money;
import com.tradingglobal3d.core.storage.SaveManager;
import com.tradingglobal3d.core.trading.Order;
import com.tradingglobal3d.core.trading.OrderSide;
import com.tradingglobal3d.mobile.TradingWebBridge;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.time.LocalDate;
import java.util.HashMap;
import java.util.Map;

import static org.junit.Assert.*;

public class PortraitIntegrationTest {
    @Rule public TemporaryFolder temp = new TemporaryFolder();

    @Test public void fourLotsCannotFillTenForLimitOrMarket() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temp.newFolder()));
        String catalog = new String(Files.readAllBytes(Paths.get("src/main/assets/data/market_universe.json")), StandardCharsets.UTF_8);
        game.setCatalog(InstrumentCatalog.fromJsonString(catalog));
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("25000000"));
        game.getClock().advanceGameSeconds(1800);
        Account player = game.getPersonalAccount();
        String instrument = "IDX:BBCA";
        Money before = player.getAvailableCash(Currency.IDR);
        Order maker = Order.createLimit("PORTRAIT-MAKER", instrument, "ACC-NPC-MM-01",
                OrderSide.SELL, cash(9000), 400, game.getGameTimestamp());
        assertTrue(game.submitOrder(maker).isSuccess);
        assertEquals(400, maker.getRemainingQuantity());

        TradingWebBridge bridge = new TradingWebBridge(game);
        JSONObject draft = new JSONObject().put("instrumentId", instrument).put("accountId", player.getId())
                .put("side", "BUY").put("quantity", 1000).put("type", "LIMIT")
                .put("limitPrice", "9000").put("requestId", "PORTRAIT-LIMIT");
        JSONObject limit = new JSONObject(bridge.submitOrder(draft.toString()));
        assertEquals("OPEN", limit.getString("status"));
        assertEquals(0, limit.getLong("filledQuantity"));
        assertEquals(1000, limit.getLong("remainingQuantity"));
        assertTrue(limit.getBoolean("canCancel"));
        assertEquals(cash(9013500), player.getReservedCash(Currency.IDR));
        assertEquals("9013500", limit.getString("orderCashHeldRaw"));
        assertEquals("15986500", limit.getString("accountCashAvailableRaw"));
        assertEquals("CANCELLED", new JSONObject(bridge.cancelOrder("PORTRAIT-LIMIT")).getString("status"));

        draft.remove("limitPrice");
        draft.put("type", "MARKET").put("requestId", "PORTRAIT-MARKET");
        JSONObject market = new JSONObject(bridge.submitOrder(draft.toString()));
        assertEquals("CANCELLED", market.getString("status"));
        assertEquals(0, market.getLong("filledQuantity"));
        assertEquals(1000, market.getLong("cancelledQuantity"));
        assertFalse(market.getBoolean("canCancel"));
        assertEquals(Money.zero(Currency.IDR), player.getReservedCash(Currency.IDR));
        assertEquals(before, player.getAvailableCash(Currency.IDR));
        assertEquals("0", market.getString("orderCashHeldRaw"));
        assertEquals("25000000", market.getString("accountCashAvailableRaw"));
        assertEquals(400, maker.getRemainingQuantity());
        assertTrue(game.reconcileAll());
    }

    @Test public void loanCeilingsAndReviewedVersionAreSpecificToBorrowerAndTenor() throws Exception {
        InstallmentLoanManager manager = new InstallmentLoanManager();
        EconomyLedger ledger = new EconomyLedger();
        Account personal = new Account("QA-PERSONAL", "Pribadi", AccountType.PERSONAL, null);
        Account company = new Account("QA-COMPANY", "Ritel QA A", AccountType.COMPANY, null);
        Account other = new Account("QA-OTHER", "Ritel QA B", AccountType.COMPANY, null);
        String work = "LOAN-CORP-01";
        String unsecured = "LOAN-PERS-02";

        JSONObject shortQuote = manager.getLoanQuote(unsecured, personal, cash(2_000_000), 7, null, null);
        JSONObject longQuote = manager.getLoanQuote(unsecured, personal, cash(2_000_000), 30, null, null);
        assertEquals("50000000", shortQuote.getString("maxPrincipalRaw"));
        assertNotEquals(shortQuote.getString("quoteVersion"), longQuote.getString("quoteVersion"));
        assertThrows(IllegalArgumentException.class,
                () -> manager.getLoanQuote(unsecured, company, cash(1_000_000), 7, null, null));
        assertThrows(IllegalArgumentException.class,
                () -> manager.getLoanQuote(work, personal, cash(1_000_000), 14, null, cash(5_000_000)));
        assertThrows(IllegalArgumentException.class,
                () -> manager.getLoanQuote(work, company, cash(500_000), 14, null, cash(5_000_000)));

        JSONObject limited = manager.getLoanQuote(work, company, cash(1_000_000), 14, null, cash(2_500_000));
        JSONObject belowMinimum = manager.getLoanQuote(work, other, cash(1_000_000), 14, null, cash(500_000));
        assertEquals("2500000", limited.getString("maxPrincipalRaw"));
        assertEquals("500000", belowMinimum.getString("maxPrincipalRaw"));
        assertTrue(limited.getBoolean("eligible"));
        assertFalse(belowMinimum.getBoolean("eligible"));
        String version = limited.getString("quoteVersion");
        IllegalStateException stale = assertThrows(IllegalStateException.class, () ->
                manager.disburseReviewedLoan("QA-STALE", work, other, cash(1_000_000), 14,
                        null, cash(2_500_000), version, ledger, 0));
        assertTrue(stale.getMessage().contains("STALE_QUOTE"));
        assertEquals(cash(0), other.getAvailableCash(Currency.IDR));

        JSONObject settled = manager.disburseReviewedLoan("QA-COMPANY-LOAN", work, company, cash(1_000_000), 14,
                null, cash(2_500_000), version, ledger, 0);
        assertEquals(company.getId(), settled.getString("accountId"));
        assertEquals(version, settled.getString("quoteVersion"));
        assertEquals(cash(995_000), company.getAvailableCash(Currency.IDR));
        assertEquals(cash(0), personal.getAvailableCash(Currency.IDR));
        assertEquals("1500000", manager.getLoanQuote(work, company, cash(1_000_000), 14,
                null, cash(2_500_000)).getString("maxPrincipalRaw"));
        assertTrue(ledger.reconcile(company, Currency.IDR));
    }

    @Test public void ipoHistoryShowsActualAllotmentRefundAndCurrencyForPersonalAccount() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temp.newFolder()));
        String catalog = new String(Files.readAllBytes(Paths.get("src/main/assets/data/market_universe.json")), StandardCharsets.UTF_8);
        game.setCatalog(InstrumentCatalog.fromJsonString(catalog));
        game.initializeNewGame(GameMode.INTERNAL_MARKET, new BigDecimal("25000000"));
        CorporateActionService service = game.getCorporateService();
        Account player = game.getPersonalAccount();
        Account other = new Account("OTHER-IPO", "Pemesan lain", AccountType.PERSONAL, null);
        Money usd = Money.of(100, Currency.USD);
        player.creditCash(usd);
        other.creditCash(usd);
        other.creditCash(cash(25_000_000));
        Map<String, Account> accounts = new HashMap<>(Map.of(player.getId(), player, other.getId(), other));
        LocalDate listing = game.getClock().getCurrentDate().plusDays(5);
        long now = game.getGameTimestamp();

        IpoOffering full = new IpoOffering("UI-FULL", "FULL", "Penuh", Currency.IDR, cash(100), 100, 1000, listing);
        IpoOffering partial = new IpoOffering("UI-PART", "PART", "Sebagian", Currency.IDR, cash(100), 100, 1000, listing);
        IpoOffering none = new IpoOffering("UI-NONE", "NONE", "Nihil", Currency.IDR, cash(100), 100, 100, listing);
        IpoOffering cancelled = new IpoOffering("UI-CANCEL", "CANCEL", "Batal", Currency.USD, Money.of(2, Currency.USD), 1, 10, listing);
        for (IpoOffering offering : new IpoOffering[]{full, partial, none, cancelled}) service.registerIpoOffering(offering);
        IpoSubscription fullOrder = service.orderIpo(full, player, 10, "FULL", now);
        IpoSubscription partialOrder = service.orderIpo(partial, player, 10, "PART", now);
        IpoSubscription noneOrder = service.orderIpo(none, player, 1, "NONE", now);
        IpoSubscription cancelledOrder = service.orderIpo(cancelled, player, 10, "CANCEL", now);
        IpoSubscription otherOrder = service.orderIpo(partial, other, 10, "OTHER", now);
        service.orderIpo(none, other, 200, "OTHER-NONE", now);
        for (IpoOffering offering : new IpoOffering[]{full, partial, none})
            service.allotIpo(offering, 1.0, accounts, game.getLedger(), now + 1);
        assertTrue(service.cancelSubscription(cancelledOrder.getId(), player));
        assertEquals(10, fullOrder.getAllottedLots());
        assertEquals(5, partialOrder.getAllottedLots());
        assertEquals(0, noneOrder.getAllottedLots());
        assertEquals(Money.zero(Currency.USD), player.getReservedCash(Currency.USD));

        JSONArray history = new JSONArray(new TradingWebBridge(game).getMyIpoSubscriptions());
        for (IpoSubscription order : new IpoSubscription[]{fullOrder, partialOrder, noneOrder, cancelledOrder}) {
            JSONObject result = null;
            for (int i = 0; i < history.length(); i++) {
                JSONObject item = history.getJSONObject(i);
                assertNotEquals(otherOrder.getId(), item.getString("id"));
                if (order.getId().equals(item.getString("id"))) result = item;
            }
            assertNotNull(result);
            assertEquals(player.getId(), result.getString("accountId"));
            assertEquals(order.getReservedMoney().getCurrency().name(), result.getString("currency"));
            assertEquals(order.getStatus().name(), result.getString("status"));
            assertEquals(order.getAllottedLots(), result.getLong("allottedLots"));
            Money expectedRefund = order == cancelledOrder ? order.getReservedMoney() : order.getRefundMoney();
            assertEquals(expectedRefund.format(), result.getString("refundMoney"));
        }
    }

    private static Money cash(long amount) {
        return Money.of(amount, Currency.IDR);
    }
}
