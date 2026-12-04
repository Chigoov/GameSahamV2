package com.tradingglobal3d.core;

import com.tradingglobal3d.core.business.OperatingCompany;
import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.economy.LedgerEntryType;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.model.GameMode;
import com.tradingglobal3d.core.model.Money;
import com.tradingglobal3d.core.storage.SaveManager;
import com.tradingglobal3d.core.trading.Order;
import com.tradingglobal3d.core.trading.OrderSide;
import com.tradingglobal3d.core.trading.OrderStatus;
import java.io.File;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import static org.junit.Assert.*;

public class BalancePlayerJourneyTest {
    @Rule public TemporaryFolder qa = new TemporaryFolder();
    private static final long START = Instant.parse("2026-12-05T00:00:00Z").toEpochMilli();
    private static final long REAL_GAME_DAY = 1_800_000L;
    private static final long GAME_DAY = 86_400_000L;

    private static Money idr(long value) { return Money.of(value, Currency.IDR); }

    private TradingFacade game(File directory, long at, boolean fresh) throws Exception {
        TradingFacade game = new TradingFacade(SaveManager.forDirectory(directory));
        time(game, at);
        game.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(Path.of("src/main/assets/data/market_universe.json"))));
        if (fresh) game.initializeNewGame(GameMode.INTERNAL_MARKET, idr(50_000_000).getAmount());
        else assertTrue(game.startOrResume());
        return game;
    }

    private static void time(TradingFacade game, long at) {
        game.setRealTimeClock(Clock.fixed(Instant.ofEpochMilli(at), ZoneOffset.UTC));
    }

    private static void move(TradingFacade game, int fromDay, int toDay, boolean offline) {
        long before = game.getGameTimestamp();
        if (offline) game.onAppLifecycleChanged(false);
        time(game, START + toDay * REAL_GAME_DAY);
        if (offline) game.onAppLifecycleChanged(true);
        else game.syncClock();
        assertEquals((toDay - fromDay) * GAME_DAY, game.getGameTimestamp() - before);
    }

    private static void trade(TradingFacade game, OrderSide side, int price, String key) {
        String player = game.getPersonalAccount().getId();
        OrderSide makerSide = side == OrderSide.BUY ? OrderSide.SELL : OrderSide.BUY;
        long now = game.getGameTimestamp();
        game.submitOrder(Order.createLimit(key + "-npc", "IDX:BBCA", "ACC-NPC-MM-01", makerSide, idr(price), 1000, now));
        Order order = Order.createLimit(key + "-player", "IDX:BBCA", player, side, idr(price), 1000, now);
        game.submitOrder(order);
        assertEquals(OrderStatus.FILLED, order.getStatus());
    }

    private static void roundTrip(TradingFacade game, int sell, String key) {
        trade(game, OrderSide.BUY, 9_000, key + "-buy");
        trade(game, OrderSide.SELL, sell, key + "-sell");
    }

    private static JSONObject snapshot(TradingFacade game, int day) throws Exception {
        var player = game.getPersonalAccount();
        assertTrue(game.getLedger().reconcile(player, Currency.IDR));
        var career = game.getCareerManager();
        var position = player.getPosition("IDX:BBCA");
        JSONObject result = new JSONObject().put("day", day)
                .put("personalCash", player.getAvailableCash(Currency.IDR).getAmount())
                .put("held", player.getReservedCash(Currency.IDR).getAmount())
                .put("netWorth", game.getPersonalNetWorth().getAmount())
                .put("realizedGross", position == null ? 0 : position.getRealizedPnLAmount())
                .put("unrealized", position == null ? 0 : position.getUnrealizedPnL().getAmount())
                .put("shares", position == null ? 0 : position.getQuantity())
                .put("debt", game.getInstallmentLoanManager().getTotalOutstandingLiability(player.getId()).getAmount());
        var firstPay = career.getSessionReports().stream().filter(report -> report.getSalaryReceived().isPositive())
                .findFirst().orElse(null);
        result.put("career", new JSONObject(game.getSnapshotJson()).getJSONObject("career")
                .put("salary", career.getCurrentRank().getDailySalary().getAmount())
                .put("firstPaid", firstPay == null ? JSONObject.NULL : firstPay.getDate().toString())
                .put("firstPay", firstPay == null ? 0 : firstPay.getSalaryReceived().getAmount()));
        OperatingCompany company = game.getCompanyManager().getCompany("JASA1");
        if (company != null) {
            var account = game.getAccount(company.getAccountId());
            assertTrue(game.getLedger().reconcile(account, Currency.IDR));
            Money ledgerCash = Money.zero(Currency.IDR);
            for (var entry : game.getLedger().getEntriesForAccount(company.getAccountId()))
                ledgerCash = entry.isCredit() ? ledgerCash.add(entry.getAmount()) : ledgerCash.subtract(entry.getAmount());
            assertEquals(account.getTotalCash(Currency.IDR), ledgerCash);
            JSONObject review = game.previewCompanyInsolvency(company.getId());
            Money requirement = company.getPayrollArrears().add(company.calculateDailyPayroll())
                    .add(company.calculateDailyOperatingCost()).subtract(account.getAvailableCash(Currency.IDR));
            result.put("company", new JSONObject().put("cash", account.getTotalCash(Currency.IDR).getAmount())
                    .put("arrears", company.getPayrollArrears().getAmount()).put("operating", company.isOperating())
                    .put("payroll", company.calculateDailyPayroll().getAmount()).put("operations", company.calculateDailyOperatingCost().getAmount())
                    .put("fundingNeeded", requirement.isPositive() ? requirement.getAmount() : 0)
                    .put("oldestUnpaid", review.opt("oldestVerifiedDueAt"))
                    .put("canClose", review.getBoolean("eligible")).put("blockers", review.getJSONArray("blockers")));
        }
        return result;
    }

    @Test public void playerJourneysBusinessRecoveryAndSponsorCalendars() throws Exception {
        JSONObject evidence = new JSONObject();
        for (String kind : new String[]{"control", "career", "career-no-sponsor", "one-trade", "active", "casual"}) {
            TradingFacade game = game(qa.newFolder(), START, true);
            if (kind.equals("career") || kind.equals("active")) {
                assertTrue(game.claimDailySponsor("qa-grant").getBoolean("success"));
                if (kind.equals("career")) {
                    game.tick(1);
                    evidence.put("careerAfterGrant", snapshot(game, 0));
                }
                assertTrue(game.claimMission("MIS-03").isPositive());
            }
            if (kind.equals("one-trade")) trade(game, OrderSide.BUY, 9_000, kind);
            if (kind.equals("active") || kind.equals("casual")) roundTrip(game, kind.equals("active") ? 9_000 : 8_100, kind);
            if (kind.equals("active")) {
                assertTrue(game.claimMission("MIS-01").isPositive());
                Money startingCash = game.getPersonalAccount().getAvailableCash(Currency.IDR);
                int ledgerSize = game.getLedger().getEntryCount();
                JSONObject preview = game.previewFoundCompany("JASA1", "JASA", idr(25_000_000));
                assertEquals(6_000_000, preview.getLong("dailyFixedCost"));
                assertTrue(preview.getBoolean("affordable"));
                assertEquals(startingCash, game.getPersonalAccount().getAvailableCash(Currency.IDR));
                assertNull(game.getCompanyManager().getCompany("JASA1"));
                assertEquals(ledgerSize, game.getLedger().getEntryCount());
                game.foundCompany("JASA1", "Jasa QA", "JASA", idr(25_000_000));
                assertEquals(startingCash.subtract(idr(25_000_000)), game.getPersonalAccount().getAvailableCash(Currency.IDR));
            }
            JSONArray states = new JSONArray().put(snapshot(game, 0));
            move(game, 0, 7, false);
            states.put(snapshot(game, 7));
            if (kind.equals("active")) {
                for (int day = 7; day <= 28; day += 7) {
                    roundTrip(game, 9_000, "weekly-" + day);
                    move(game, day, Math.min(30, day + 7), true);
                }
            } else move(game, 7, 30, true);
            states.put(snapshot(game, 30));
            if (kind.equals("active")) {
                JSONObject summary = game.getLastOfflineCatchupReport().getJSONObject("companyOperations");
                JSONObject firm = summary.getJSONArray("businesses").getJSONObject(0);
                assertEquals(130_820_000, summary.getLong("personalCash"));
                assertEquals(18_794_000, summary.getLong("netWorth"));
                assertEquals(112_026_000, firm.getLong("arrears"));
                assertFalse(firm.isNull("fundingShortfallSince"));
            }
            if (kind.equals("casual")) {
                assertEquals(idr(49_066_250), game.getPersonalAccount().getAvailableCash(Currency.IDR));
                assertTrue(game.claimDailySponsor("qa-recovery").getBoolean("success"));
                states.put(snapshot(game, 30));
            }
            if (kind.equals("control"))
                assertEquals(idr(50_000_000), game.getPersonalAccount().getAvailableCash(Currency.IDR));
            evidence.put(kind, states);
        }
        evidence.put("recovery", checkRecovery());
        evidence.put("sectorSensitivity", sectors());
        evidence.put("sponsorCalendar", sponsor());
        evidence.put("careerAlternatives", careerAlternatives());
        Files.writeString(Path.of("balance-evidence.json"), evidence.toString(2));
    }

    private JSONObject checkRecovery() throws Exception {
        JSONObject evidence = new JSONObject();
        for (String action : new String[]{"early", "late", "close"}) {
            File save = qa.newFolder();
            TradingFacade game = game(save, START, true);
            game.foundCompany("JASA1", "Jasa QA", "JASA", idr(25_000_000));
            int actionDay = action.equals("early") ? 4 : 12;
            move(game, 0, actionDay, false);
            JSONObject result = new JSONObject().put("before", snapshot(game, actionDay));
            if (action.equals("close")) {
                JSONObject quote = game.previewCompanyInsolvency("JASA1");
                assertTrue(quote.toString(), quote.getBoolean("eligible"));
                assertTrue(game.submitCompanyInsolvency("JASA1", "qa-close", quote.getString("version")).getBoolean("success"));
                assertFalse(game.getCompanyManager().getCompany("JASA1").isOperating());
            } else {
                var company = game.getCompanyManager().getCompany("JASA1");
                assertEquals(!action.equals("early"), company.getPayrollArrears().isPositive());
                game.transferCompanyCapital("JASA1", true, idr(10_000_000));
            }
            result.put("afterAction", snapshot(game, actionDay));
            move(game, actionDay, Math.max(7, actionDay + 1), true);
            result.put("followUp", snapshot(game, Math.max(7, actionDay + 1)));
            move(game, Math.max(7, actionDay + 1), 30, true);
            game.save();
            game = game(save, START + 30 * REAL_GAME_DAY, false);
            JSONObject end = snapshot(game, 30);
            if (action.equals("close")) {
                assertEquals(result.getJSONObject("before").getJSONObject("company").getLong("arrears"), end.getJSONObject("company").getLong("arrears"));
                assertFalse(end.getJSONObject("company").getBoolean("operating"));
            } else assertTrue(end.getJSONObject("company").getLong("arrears") > 0);
            evidence.put(action, result.put("day30", end));
        }
        return evidence;
    }

    private JSONArray sectors() throws Exception {
        JSONArray values = new JSONArray();
        for (String sector : new String[]{"JASA", "ENERGY", "RITEL", "TECHNOLOGY", "MANUFAKTUR"}) {
            for (double demand : new double[]{0.7, 1.0, 1.3}) {
                TradingFacade game = game(qa.newFolder(), START, true);
                long ledgerBefore = game.getLedger().getEntryCount();
                var company = game.foundCompany("JASA1", sector, sector, idr(25_000_000));
                assertEquals(ledgerBefore + 2, game.getLedger().getEntryCount());
                long day = game.getGameTimestamp() / GAME_DAY;
                JSONObject row = new JSONObject().put("sector", sector).put("demand", demand)
                        .put("payroll", company.calculateDailyPayroll().getAmount()).put("operations", company.calculateDailyOperatingCost().getAmount())
                        .put("firstRevenue", company.calculateDailyRevenue(day, demand).getAmount());
                var account = game.getAccount(company.getAccountId());
                int firstShortfall = 0;
                for (int i = 1; i <= 30; i++) {
                    game.getCompanyManager().processDailyOperations(account, company, game.getLedger(), game.getGameTimestamp() + (i - 1) * GAME_DAY, demand);
                    assertTrue(game.getLedger().reconcile(account, Currency.IDR));
                    if (firstShortfall == 0 && (company.getPayrollArrears().isPositive() ||
                            company.getLatestOperationsReportJson().getLong("operatingCost") < company.calculateDailyOperatingCost().getAmount().longValueExact())) firstShortfall = i;
                    if (i == 7 || i == 30) row.put("day" + i, new JSONObject()
                            .put("cash", account.getAvailableCash(Currency.IDR).getAmount()).put("arrears", company.getPayrollArrears().getAmount()));
                }
                values.put(row.put("firstShortfall", firstShortfall));
            }
        }
        return values;
    }

    private JSONArray careerAlternatives() throws Exception {
        JSONArray alternatives = new JSONArray();
        for (long starting : new long[]{10_000_000, 50_000_000, 250_000_000, 49_066_250}) {
            for (long grant : new long[]{25_000_000, 10_000_000}) {
                TradingFacade game = game(qa.newFolder(), START, true);
                game.initializeNewGame(GameMode.INTERNAL_MARKET, idr(starting).getAmount());
                var account = game.getPersonalAccount();
                if (grant == 25_000_000) assertTrue(game.claimDailySponsor("current").getBoolean("success"));
                else game.getLedger().recordMutation("qa-proposed-grant", account, LedgerEntryType.BAILOUT,
                        idr(grant), true, game.getGameTimestamp(), "Simulasi saja");
                game.tick(1);
                boolean wealthMission = game.getCareerManager().getAllMissions().stream()
                        .anyMatch(m -> m.getId().equals("MIS-03") && m.isCompleted());
                if (wealthMission) game.claimMission("MIS-03");
                JSONObject initial = snapshot(game, 0);
                if (grant == 10_000_000) {
                    move(game, 0, 1, false);
                    game.getCareerManager().boostReputation(10);
                    game.evaluateCareerPromotion();
                    move(game, 1, 7, false);
                } else move(game, 0, 7, false);
                JSONObject week = snapshot(game, 7);
                move(game, 7, 30, true);
                alternatives.put(new JSONObject().put("initialCapital", starting).put("grant", grant)
                        .put("educationRep", grant == 10_000_000 ? 10 : 0).put("mission", wealthMission)
                        .put("day0", initial).put("day7", week).put("day30", snapshot(game, 30)));
            }
        }
        return alternatives;
    }

    private JSONObject sponsor() throws Exception {
        File save = qa.newFolder();
        long midnight = Instant.parse("2026-12-05T17:00:00Z").toEpochMilli();
        TradingFacade game = game(save, midnight - 4 * REAL_GAME_DAY, true);
        JSONObject before = game.getDailySponsorStatus();
        assertEquals(midnight, before.getLong("nextClaimAt"));
        assertTrue(game.claimDailySponsor("before-midnight").getBoolean("success"));
        time(game, midnight - 1);
        game.syncClock();
        JSONObject streak = game.getDailyStreakJson();
        assertTrue(streak.getBoolean("isStreakBroken"));
        assertFalse(game.claimDailySponsor("same-date").getBoolean("success"));
        time(game, midnight);
        assertTrue(game.getDailySponsorStatus().getBoolean("eligible"));
        assertTrue(game.claimDailySponsor("second-date").getBoolean("success"));
        Money cash = game.getPersonalAccount().getAvailableCash(Currency.IDR);
        game = game(save, midnight, false);
        assertFalse(game.claimDailySponsor("fresh-id-after-reload").getBoolean("success"));
        assertTrue(game.claimDailySponsor("second-date").getBoolean("success"));
        assertEquals(cash, game.getPersonalAccount().getAvailableCash(Currency.IDR));
        assertTrue(game.getLedger().reconcile(game.getPersonalAccount(), Currency.IDR));
        return new JSONObject().put("before", before).put("streak", streak)
                .put("afterReload", game.getDailySponsorStatus()).put("cash", cash.getAmount());
    }
}
