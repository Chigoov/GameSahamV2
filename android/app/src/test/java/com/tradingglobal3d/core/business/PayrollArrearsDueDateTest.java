package com.tradingglobal3d.core.business;

import com.tradingglobal3d.core.economy.LedgerEntryType;
import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.loans.LoanContract;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.model.Money;
import com.tradingglobal3d.core.model.Position;
import com.tradingglobal3d.core.storage.SaveManager;
import com.tradingglobal3d.core.trading.Order;
import com.tradingglobal3d.core.trading.OrderSide;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import static org.junit.Assert.*;

public class PayrollArrearsDueDateTest {
    @Rule public TemporaryFolder temp = new TemporaryFolder();

    @Test
    public void preservesUnknownLegacyBalanceAndPaysOldestVerifiedAccrualFirst() throws Exception {
        JSONObject legacy = new JSONObject().put("id", "retail").put("name", "Ritel")
                .put("sector", "retail").put("accountId", "firm").put("payrollArrears", "20");
        OperatingCompany company = OperatingCompany.fromJsonObject(legacy);
        assertTrue(company.hasPayrollArrearsWithoutDueDate());
        assertNull(company.getOldestVerifiedPayrollDueAt());

        company.accruePayroll(Money.of(40, Currency.IDR), 100L);
        company.accruePayroll(Money.of(50, Currency.IDR), 200L);
        company.applyPayrollPayment(Money.of(25, Currency.IDR));
        company = OperatingCompany.fromJsonObject(company.toJsonObject());
        assertFalse(company.hasPayrollArrearsWithoutDueDate());
        assertEquals(Long.valueOf(100L), company.getOldestVerifiedPayrollDueAt());
        assertEquals(Money.of(85, Currency.IDR), company.getPayrollArrears());

        company.applyPayrollPayment(Money.of(35, Currency.IDR));
        assertEquals(Long.valueOf(200L), company.getOldestVerifiedPayrollDueAt());
        company.applyPayrollPayment(Money.of(50, Currency.IDR));
        assertNull(company.getOldestVerifiedPayrollDueAt());
        assertTrue(company.getPayrollArrears().isZero());
    }

    @Test
    public void insolvencyPreviewUsesAllThreeConditionsAndDoesNotChangeCompany() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temp.newFolder()));
        assertTrue(game.startOrResume());
        Money seed = Money.of(25_000_000, Currency.IDR);
        game.getLedger().recordMutation("QA-OWNER-SEED", game.getPersonalAccount(), LedgerEntryType.INITIAL_CAPITAL,
                seed, true, game.getGameTimestamp(), "QA");
        OperatingCompany company = game.foundCompany("QA-RETAIL", "Ritel QA", "Ritel", seed);
        company.accruePayroll(seed, game.getGameTimestamp());
        game.getClock().advanceGameSeconds(3 * 86_400L - 1);
        assertFalse(game.previewCompanyInsolvency(company.getId()).getBoolean("agedArrears"));
        game.getClock().advanceGameSeconds(1);
        JSONObject covered = game.previewCompanyInsolvency(company.getId());
        assertTrue(covered.getBoolean("agedArrears"));
        assertFalse(covered.getBoolean("cashShortfall"));
        assertFalse(covered.getBoolean("balanceSheetDeficit"));
        assertFalse(covered.getBoolean("eligible"));

        company.accruePayroll(Money.of(1, Currency.IDR), game.getGameTimestamp());
        String before = company.toJsonObject().toString();
        int entries = game.getLedger().getEntryCount();
        JSONObject exposed = game.previewCompanyInsolvency(company.getId());
        assertTrue(exposed.getBoolean("eligible"));
        assertEquals(25_000_001L, exposed.getLong("dueLiabilities"));
        assertEquals(before, company.toJsonObject().toString());
        assertEquals(entries, game.getLedger().getEntryCount());

        company.accruePayroll(Money.of(1, Currency.IDR), game.getGameTimestamp());
        JSONObject stale = game.submitCompanyInsolvency(company.getId(), "QA-STALE", exposed.getString("version"));
        assertEquals("REVIEW_REQUIRED", stale.getString("status"));
        assertTrue(company.isOperating());

        String requestId = "QA-INSOLVENCY";
        String version = stale.getJSONObject("preview").getString("version");
        String companyId = company.getId();
        var saveFile = game.getSaveManager().getSaveFile().toPath();
        byte[] previousSave = java.nio.file.Files.readAllBytes(saveFile);
        game.getSaveManager().setWriteAuthority(() -> false);
        assertThrows(IllegalStateException.class, () -> game.submitCompanyInsolvency(companyId, requestId, version));
        assertTrue(game.areFinancialWritesBlocked());
        assertArrayEquals(previousSave, java.nio.file.Files.readAllBytes(saveFile));
        long initialAcceptance = company.getInsolvency().getLong("acceptedAt");
        game.getSaveManager().setWriteAuthority(() -> true);
        assertThrows(IllegalStateException.class, () -> game.submitCompanyInsolvency(companyId, "QA-WRONG-ID", version));
        assertThrows(IllegalStateException.class, () -> game.submitCompanyInsolvency(companyId, requestId, version + "-wrong"));
        assertArrayEquals(previousSave, java.nio.file.Files.readAllBytes(saveFile));
        JSONObject receipt = game.submitCompanyInsolvency(companyId, requestId, version);
        assertFalse(game.areFinancialWritesBlocked());
        assertEquals(initialAcceptance, receipt.getLong("acceptedAt"));
        assertFalse(company.isOperating());
        assertEquals("IN_SETTLEMENT", receipt.getString("status"));
        assertEquals(game.getClock().getCurrentDate().plusDays(1).atStartOfDay()
                .toInstant(java.time.ZoneOffset.ofHours(7)).toEpochMilli(), receipt.getLong("startsAt"));
        assertTrue(game.load());
        OperatingCompany restored = game.getCompanyManager().getCompany(companyId);
        assertFalse(restored.isOperating());
        JSONObject retried = game.submitCompanyInsolvency(companyId, requestId, version);
        assertEquals(requestId, retried.getString("requestId"));
        assertEquals(version, retried.getString("version"));
        assertEquals(receipt.getLong("acceptedAt"), retried.getLong("acceptedAt"));
        assertEquals(receipt.getLong("startsAt"), retried.getLong("startsAt"));
        assertEquals(receipt.getJSONObject("review").getLong("totalLiabilities"),
                retried.getJSONObject("review").getLong("totalLiabilities"));
        assertThrows(IllegalStateException.class, () -> game.submitCompanyInsolvency(companyId, "QA-DUPLICATE", version));
        assertThrows(IllegalStateException.class, () -> game.transferCompanyCapital(companyId, true, seed));
        Money frozenPayroll = restored.getPayrollArrears();
        game.getCompanyManager().processDailyOperations(game.getAccount(restored.getAccountId()), restored, game.getLedger(),
                receipt.getLong("startsAt"));
        assertEquals(frozenPayroll, restored.getPayrollArrears());
        assertEquals(entries, game.getLedger().getEntryCount());

        long secondsToSettlement = (receipt.getLong("startsAt") - game.getGameTimestamp()) / 1000;
        game.advanceWorldSecondsForTest(secondsToSettlement);
        JSONObject closed = restored.getInsolvency();
        assertEquals("CLOSED", closed.getString("status"));
        assertEquals(receipt.getLong("startsAt"), closed.getJSONObject("outcome").getLong("closedAt"));
        assertEquals(25_000_000L, closed.getJSONObject("outcome").getLong("payrollPaid"));
        assertEquals(2L, closed.getJSONObject("outcome").getLong("payrollUnpaid"));
        assertTrue(game.reconcileAll());
        game.save();
        assertTrue(game.load());
        JSONObject settled = game.submitCompanyInsolvency(companyId, requestId, version);
        assertEquals("CLOSED", settled.getString("status"));
        assertTrue(game.getAccount(restored.getAccountId()).getTotalCash(Currency.IDR).isZero());
        long paidEntries = game.getLedger().getEntriesForAccount(restored.getAccountId()).stream()
                .filter(entry -> entry.getRequestId().equals("INSOLVENCY-" + companyId + "-PAYROLL")).count();
        assertEquals(1, paidEntries);
    }

    @Test
    public void dueBalanceUsesWibMidnightAndExcludesFutureInstallments() {
        long start = java.time.LocalDate.of(2026, 11, 29).atStartOfDay()
                .toInstant(java.time.ZoneOffset.ofHours(7)).toEpochMilli();
        LoanContract loan = new LoanContract("QA-LOAN", "QA", "QA-COMPANY", Money.of(700, Currency.IDR), 7, start);
        long firstDue = start + 86_400_000L;
        assertTrue(loan.getDueBalance(firstDue - 1).amount().isZero());
        assertEquals(Long.valueOf(firstDue), loan.getDueBalance(firstDue).oldestDueAt());
        assertEquals(Money.of(100, Currency.IDR), loan.getDueBalance(firstDue).amount());
        assertTrue(loan.getDueBalance(firstDue).datesVerified());
    }

    @Test
    public void insolvencyAllocatesOneRupiahRemainderByLoanIdAndRetainsUnpaidClaims() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temp.newFolder()));
        assertTrue(game.startOrResume());
        Money seed = Money.of(25_000_000, Currency.IDR);
        OperatingCompany company = game.foundCompany("QA-CLAIMS", "Usaha QA", "Ritel", seed);
        var account = game.getAccount(company.getAccountId());
        var loans = game.getInstallmentLoanManager();
        for (int i = 0; i < 2; i++) loans.disburseLoan("LOAN-CORP-01", account, Money.of(1_000_000, Currency.IDR),
                7, game.getLedger(), game.getGameTimestamp());
        game.getLedger().recordMutation("QA-DRAIN", account, LedgerEntryType.TRANSACTION_FEE,
                Money.of(1_989_999, Currency.IDR), false, game.getGameTimestamp(), "QA");
        company.accruePayroll(seed, game.getGameTimestamp());
        game.getClock().advanceGameSeconds(3 * 86_400L);
        JSONObject preview = game.previewCompanyInsolvency(company.getId());
        assertTrue(preview.getBoolean("eligible"));
        JSONObject receipt = game.submitCompanyInsolvency(company.getId(), "QA-CLAIMS", preview.getString("version"));
        game.advanceWorldSecondsForTest((receipt.getLong("startsAt") - game.getGameTimestamp()) / 1000);

        JSONObject outcome = company.getInsolvency().getJSONObject("outcome");
        var payments = outcome.getJSONArray("loanPayments");
        assertEquals(2, payments.length());
        assertEquals(1, payments.getJSONObject(0).getLong("paid"));
        assertEquals(999_999, payments.getJSONObject(0).getLong("unpaid"));
        assertEquals(0, payments.getJSONObject(1).getLong("paid"));
        assertEquals(1_000_000, payments.getJSONObject(1).getLong("unpaid"));
        assertTrue(payments.getJSONObject(0).getString("loanId").compareTo(payments.getJSONObject(1).getString("loanId")) < 0);
        assertTrue(game.reconcileAll());
        game.save();
        assertTrue(game.load());
        assertEquals(LoanContract.LoanStatus.INSOLVENT_CLOSED, game.getInstallmentLoanManager()
                .getLoan(payments.getJSONObject(0).getString("loanId")).getStatus());
    }

    @Test
    public void insolvencyWaitsForSuspendedAssetAndPersistsProceedsOfPartialRealization() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temp.newFolder()));
        game.setCatalog(com.tradingglobal3d.core.market.InstrumentCatalog.fromJsonString(java.nio.file.Files.readString(
                java.nio.file.Path.of("src/main/assets/data/market_universe.json"))));
        assertTrue(game.startOrResume());
        Money initial = Money.of(25_000_000, Currency.IDR);
        OperatingCompany company = game.foundCompany("QA-ASSET", "Usaha QA", "Ritel", initial);
        var account = game.getAccount(company.getAccountId());
        var instrument = game.getCatalog().getById("IDX:BMRI");
        assertNotNull(instrument);
        long quantity = instrument.getLotSize();
        var price = instrument.getCurrentPrice().getAmount();
        account.addPosition(new Position(instrument.getTicker(), "IDX", Currency.IDR, 2 * quantity, price, price));
        game.getLedger().recordMutation("QA-ESTATE-USD", account, LedgerEntryType.INITIAL_CAPITAL,
                Money.of(1, Currency.USD), true, game.getGameTimestamp(), "QA");
        company.accruePayroll(Money.of(100_000_000, Currency.IDR), game.getGameTimestamp());
        game.getClock().advanceGameSeconds(3 * 86_400L);
        var bid = instrument.roundUpToIdxTick(price.multiply(new java.math.BigDecimal("0.90")));
        var buyer = game.getPersonalAccount();
        var order = Order.createLimit("QA-ESTATE-BID", instrument.getId(), buyer.getId(),
                OrderSide.BUY, bid, quantity, game.getGameTimestamp());
        assertTrue(game.submitOrder(order).isSuccess);
        JSONObject preview = game.previewCompanyInsolvency(company.getId());
        assertTrue(preview.getBoolean("eligible"));
        JSONObject receipt = game.submitCompanyInsolvency(company.getId(), "QA-ESTATE", preview.getString("version"));
        game.getMarketEngine().haltTrading(instrument.getId());
        game.advanceWorldSecondsForTest((receipt.getLong("startsAt") - game.getGameTimestamp()) / 1000);
        assertEquals("IN_SETTLEMENT", company.getInsolvency().getString("status"));
        assertEquals(2 * quantity, account.getPosition(instrument.getId()).getQuantity());
        assertEquals(100_000_000, company.getPayrollArrears().getAmount().longValueExact());
        assertTrue(game.previewCompanyInsolvency(company.getId()).getJSONArray("blockers").toString().contains("penjualan aset"));
        assertTrue(game.load());
        company = game.getCompanyManager().getCompany(company.getId());
        assertEquals("IN_SETTLEMENT", company.getInsolvency().getString("status"));
        game.getMarketEngine().resumeTrading(instrument.getId());
        game.advanceWorldSecondsForTest(86_400L);

        var restoredAccount = game.getAccount(company.getAccountId());
        assertEquals(quantity, restoredAccount.getPosition(instrument.getId()).getQuantity());
        assertEquals("IN_SETTLEMENT", company.getInsolvency().getString("status"));
        assertEquals(100_000_000, company.getPayrollArrears().getAmount().longValueExact());
        var realizations = company.getInsolvency().getJSONArray("realizations");
        assertEquals(2, realizations.length());
        JSONObject sale = realizations.getJSONObject(1);
        assertEquals(instrument.getId(), sale.getString("instrumentId"));
        assertEquals(quantity, sale.getLong("shares"));
        long total = initial.getAmount().longValueExact() + sale.getLong("net") + realizations.getJSONObject(0).getLong("idrNet");
        assertEquals(total, restoredAccount.getTotalCash(Currency.IDR).getAmount().longValueExact());
        assertTrue(game.reconcileAll());
        assertTrue(game.load());
        var durable = game.getCompanyManager().getCompany(company.getId()).getInsolvency();
        assertEquals("IN_SETTLEMENT", durable.getString("status"));
        assertEquals(sale.getString("fillId"), durable.getJSONArray("realizations").getJSONObject(1).getString("fillId"));
        assertEquals(total, game.getAccount(company.getAccountId()).getTotalCash(Currency.IDR).getAmount().longValueExact());
    }

    @Test
    public void insolvencyOddLotTransfersSharesAndUsesRetailCashExactlyOnce() throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(temp.newFolder()));
        game.setCatalog(com.tradingglobal3d.core.market.InstrumentCatalog.fromJsonString(java.nio.file.Files.readString(
                java.nio.file.Path.of("src/main/assets/data/market_universe.json"))));
        assertTrue(game.startOrResume());
        Money seed = Money.of(25_000_000, Currency.IDR);
        OperatingCompany company = game.foundCompany("QA-ODD-SHARES", "Usaha QA", "Ritel", seed);
        String companyId = company.getId();
        var account = game.getAccount(company.getAccountId());
        var instrument = game.getCatalog().getById("IDX:BMRI");
        var price = instrument.getCurrentPrice().getAmount();
        account.addPosition(new Position(instrument.getTicker(), "IDX", Currency.IDR, 1, price, price));
        company.accruePayroll(Money.of(30_000_000, Currency.IDR), game.getGameTimestamp());
        game.getClock().advanceGameSeconds(3 * 86_400L);
        account.addPosition(new Position("QA-UNLISTED", "IDX", Currency.IDR, 1, price, price));
        JSONObject unsupported = game.previewCompanyInsolvency(companyId);
        assertFalse(unsupported.getBoolean("eligible"));
        assertEquals("IDX:QA-UNLISTED", unsupported.getJSONArray("unsupportedAssets").getString(0));
        account.removePosition("IDX:QA-UNLISTED");
        String version = game.previewCompanyInsolvency(companyId).getString("version");
        JSONObject receipt = game.submitCompanyInsolvency(companyId, "QA-ODD", version);
        game.advanceWorldSecondsForTest((receipt.getLong("startsAt") - game.getGameTimestamp()) / 1000);

        JSONObject settlement = company.getInsolvency();
        assertEquals("CLOSED", settlement.getString("status"));
        JSONObject sale = settlement.getJSONArray("realizations").getJSONObject(0);
        assertEquals("ODD_LOT_TRANSFER", sale.getString("type"));
        assertEquals(1, sale.getLong("shares"));
        assertEquals(0, account.getPosition(instrument.getId()).getQuantity());
        var debit = game.getLedger().getProcessedEntry(sale.getString("id") + "-BUY");
        var credit = game.getLedger().getProcessedEntry(sale.getString("id") + "-SELL");
        assertEquals("ACC-NPC-RETAIL-01", debit.getAccountId());
        assertFalse(debit.isCredit());
        assertTrue(credit.isCredit());
        assertEquals(debit.getAmount(), credit.getAmount());
        assertEquals(25_000_000L + sale.getLong("net"), settlement.getJSONObject("outcome").getLong("payrollPaid"));
        assertTrue(game.reconcileAll());
        assertTrue(game.load());
        game.advanceWorldSecondsForTest(86_400L);
        assertEquals(1, game.submitCompanyInsolvency(companyId, "QA-ODD", version).getJSONArray("realizations").length());
        assertTrue(game.reconcileAll());
    }

    @Test
    public void reopeningAfterFailedSettlementSavePaysPayrollOnceAcrossOfflineMidnight() throws Exception {
        java.io.File directory = temp.newFolder();
        long realStart = 1792756800000L;
        var realZone = java.time.ZoneOffset.UTC;
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(directory));
        game.setRealTimeClock(java.time.Clock.fixed(java.time.Instant.ofEpochMilli(realStart), realZone));
        assertTrue(game.startOrResume());
        Money seed = Money.of(25_000_000, Currency.IDR);
        String companyId = "QA-OFFLINE-PAILIT";
        OperatingCompany company = game.foundCompany(companyId, "Usaha QA", "Ritel", seed);
        company.accruePayroll(Money.of(30_000_000, Currency.IDR), game.getGameTimestamp());
        game.getClock().advanceGameSeconds(3 * 86_400L);
        String version = game.previewCompanyInsolvency(companyId).getString("version");
        JSONObject receipt = game.submitCompanyInsolvency(companyId, "QA-OFFLINE", version);
        java.nio.file.Path primary = game.getSaveManager().getSaveFile().toPath();
        byte[] committedReceipt = java.nio.file.Files.readAllBytes(primary);
        long resumeAt = realStart + 3_600_000L;
        game.setRealTimeClock(java.time.Clock.fixed(java.time.Instant.ofEpochMilli(resumeAt), realZone));
        game.getSaveManager().setWriteAuthority(() -> false);
        assertThrows(IllegalStateException.class, game::syncClock);
        assertArrayEquals(committedReceipt, java.nio.file.Files.readAllBytes(primary));
        assertEquals("CLOSED", company.getInsolvency().getString("status"));

        for (int attempt = 0; attempt < 2; attempt++) {
            TradingFacade reopened = new TradingFacade(SaveManager.forDirectory(directory));
            reopened.setRealTimeClock(java.time.Clock.fixed(java.time.Instant.ofEpochMilli(resumeAt), realZone));
            assertTrue(reopened.startOrResume());
            var restored = reopened.getCompanyManager().getCompany(companyId);
            JSONObject result = restored.getInsolvency().getJSONObject("outcome");
            assertEquals(receipt.getLong("startsAt"), result.getLong("closedAt"));
            assertEquals(25_000_000L, result.getLong("payrollPaid"));
            assertEquals(5_000_000L, result.getLong("payrollUnpaid"));
            assertEquals(1, reopened.getLedger().getEntriesForAccount(restored.getAccountId()).stream()
                    .filter(entry -> entry.getRequestId().equals("INSOLVENCY-" + companyId + "-PAYROLL")).count());
            assertTrue(reopened.reconcileAll());
        }
    }
}
