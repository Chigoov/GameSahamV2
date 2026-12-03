package com.tradingglobal3d.core.research;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.time.Instant;
import java.time.LocalDate;
import java.time.YearMonth;
import java.time.ZoneOffset;
import org.json.JSONObject;
import org.json.JSONException;

/** An immutable simulated report. Publication is a read-only projection of game time. */
public record EarningsRelease(String runId, long releaseAt, Metrics comparison, Metrics actual) {
    public static final String INSTRUMENT = "IDX:BBCA";
    private static final ZoneOffset WIB = ZoneOffset.ofHours(7);

    public record Metrics(BigDecimal revenue, BigDecimal profit) {
        public Metrics {
            if (revenue != null && revenue.signum() < 0) throw new IllegalArgumentException("Pendapatan negatif");
        }

        JSONObject json() throws JSONException {
            return new JSONObject().put("revenueRaw", rupiah(revenue)).put("netProfitRaw", rupiah(profit))
                    .put("marginPct", value(percent(profit, revenue)));
        }

        static Metrics restore(JSONObject data) throws JSONException {
            return new Metrics(decimal(data, "revenueRaw"), decimal(data, "netProfitRaw"));
        }

        private static BigDecimal decimal(JSONObject data, String key) throws JSONException {
            return data.isNull(key) ? null : new BigDecimal(data.getString(key));
        }
    }

    public EarningsRelease {
        var local = Instant.ofEpochMilli(releaseAt).atOffset(WIB);
        if (runId == null || runId.isBlank() || releaseAt <= 0 || !local.toLocalTime().equals(java.time.LocalTime.of(17, 0))
                || actual == null || actual.revenue() == null || actual.profit() == null)
            throw new IllegalArgumentException("Snapshot laporan emiten tidak valid");
    }

    public static EarningsRelease schedule(String runId, LocalDate anchor) {
        return new EarningsRelease(runId, anchor.plusDays(1).atTime(17, 0).toInstant(WIB).toEpochMilli(),
                new Metrics(new BigDecimal("25000000000000"), new BigDecimal("8000000000000")),
                new Metrics(new BigDecimal("27500000000000"), new BigDecimal("8250000000000")));
    }

    public String id() { return "EARN-IDX-BBCA-" + period(0).replace(' ', '-'); }

    public String period(int priorQuarters) {
        var anchor = Instant.ofEpochMilli(releaseAt).atOffset(WIB).toLocalDate().minusDays(1);
        var quarterStart = YearMonth.of(anchor.getYear(), ((anchor.getMonthValue() - 1) / 3) * 3 + 1);
        var closed = quarterStart.minusMonths(1L + 3L * priorQuarters);
        return "Q" + ((closed.getMonthValue() - 1) / 3 + 1) + " " + closed.getYear();
    }

    public boolean published(long now) { return now >= releaseAt; }

    public JSONObject detail(long now) throws JSONException {
        boolean released = published(now);
        JSONObject data = identity().put("success", true).put("runId", runId).put("version", 1)
                .put("period", period(0)).put("comparisonPeriod", period(1)).put("currency", "IDR")
                .put("state", released ? "PUBLISHED" : "SCHEDULED").put("releaseAt", releaseAt)
                .put("publishedAt", released ? releaseAt : JSONObject.NULL)
                .put("comparison", comparison == null ? JSONObject.NULL : comparison.json())
                .put("actual", released ? actual.json() : JSONObject.NULL);
        if (released && comparison != null) {
            BigDecimal oldRevenue = comparison.revenue(), oldProfit = comparison.profit();
            BigDecimal revenue = actual.revenue(), profit = actual.profit();
            BigDecimal marginDelta = null;
            if (oldRevenue != null && oldRevenue.signum() > 0 && revenue.signum() > 0 && oldProfit != null)
                marginDelta = percent(profit.multiply(oldRevenue).subtract(oldProfit.multiply(revenue)), revenue.multiply(oldRevenue));
            data.put("change", new JSONObject()
                    .put("revenuePct", value(oldRevenue == null ? null : percent(revenue.subtract(oldRevenue), oldRevenue)))
                    .put("netProfitPct", value(oldProfit == null || profit.signum() < 0 ? null : percent(profit.subtract(oldProfit), oldProfit)))
                    .put("netProfitDeltaRaw", rupiah(oldProfit == null ? null : profit.subtract(oldProfit)))
                    .put("marginPoints", value(marginDelta)));
        }
        return data;
    }

    public JSONObject agenda(long now) throws JSONException {
        String date = Instant.ofEpochMilli(releaseAt).atOffset(WIB).toLocalDate().toString();
        boolean ready = published(now);
        return identity().put("id", id() + "-CAL").put("title", "BBCA · Rilis laporan " + period(0))
                .put("startDate", date).put("endDate", date).put("releaseAt", releaseAt).put("category", "EARN")
                .put("details", "17.00 WIB · waktu game · Simulasi game").put("status", ready ? "Terbit" : "Terjadwal")
                .put("action", "EARNINGS").put("actionLabel", ready ? "Baca laporan" : "Lihat jadwal");
    }

    public JSONObject article(long now) throws JSONException {
        if (!published(now)) throw new IllegalStateException("Laporan belum terbit");
        JSONObject change = detail(now).optJSONObject("change");
        BigDecimal revenueGrowth = change != null && !change.isNull("revenuePct") ? new BigDecimal(change.getString("revenuePct")) : null;
        BigDecimal marginDelta = change != null && !change.isNull("marginPoints") ? new BigDecimal(change.getString("marginPoints")) : null;
        String headline = revenueGrowth != null && revenueGrowth.signum() > 0 && marginDelta != null && marginDelta.signum() < 0
                ? "BBCA: pendapatan naik " + pct(revenueGrowth) + ", margin turun" : "BBCA: laporan " + period(0) + " terbit";
        BigDecimal currentMargin = percent(actual.profit(), actual.revenue());
        BigDecimal previousMargin = comparison == null ? null : percent(comparison.profit(), comparison.revenue());
        String body = currentMargin == null ? "Margin laba bersih belum tersedia."
                : "Margin laba bersih " + pct(currentMargin) + (previousMargin == null ? "." : ", sebelumnya " + pct(previousMargin) + ".");
        return identity().put("id", id() + "-NEWS").put("category", "COMPANY").put("categoryLabel", "Laporan emiten")
                .put("relatedTicker", "BBCA").put("isPublished", true).put("publishedAt", releaseAt)
                .put("headline", headline).put("content", body);
    }

    public JSONObject exportState() throws JSONException {
        return new JSONObject().put("version", 1).put("runId", runId).put("releaseAt", releaseAt)
                .put("comparison", comparison == null ? JSONObject.NULL : comparison.json()).put("actual", actual.json());
    }

    public static EarningsRelease restore(JSONObject data, String runId) throws JSONException {
        if (data.getInt("version") != 1 || !runId.equals(data.getString("runId")))
            throw new IllegalArgumentException("Versi atau perjalanan laporan emiten tidak cocok");
        return new EarningsRelease(runId, data.getLong("releaseAt"),
                data.isNull("comparison") ? null : Metrics.restore(data.getJSONObject("comparison")),
                Metrics.restore(data.getJSONObject("actual")));
    }

    private JSONObject identity() throws JSONException {
        return new JSONObject().put("instrumentId", INSTRUMENT).put("releaseId", id()).put("simulation", true);
    }

    private static Object value(BigDecimal number) { return number == null ? JSONObject.NULL : number.toPlainString(); }
    private static Object rupiah(BigDecimal number) { return value(number == null ? null : number.stripTrailingZeros()); }
    private static String pct(BigDecimal number) { return number.toPlainString().replace('.', ',') + "%"; }
    private static BigDecimal percent(BigDecimal amount, BigDecimal basis) {
        return amount == null || basis == null || basis.signum() <= 0 ? null
                : amount.movePointRight(2).divide(basis, 1, RoundingMode.HALF_UP);
    }
}
