package com.tradingglobal3d.core.research;

import com.tradingglobal3d.core.corporate.IpoOffering;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.model.Money;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.List;
import static org.junit.Assert.*;

public class CalendarAgendaTest {
    private IpoOffering ipo() {
        return new IpoOffering("IPO-NCLD", "NCLD", "Cloud", Currency.IDR, Money.of(500, Currency.IDR), 100, 10000,
                LocalDate.parse("2026-10-18"), LocalDate.parse("2026-10-20"), LocalDate.parse("2026-10-21"), LocalDate.parse("2026-10-23"));
    }
    private long timestamp(String date) {
        return LocalDate.parse(date).atStartOfDay(ZoneId.of("Asia/Jakarta")).toInstant().toEpochMilli();
    }
    private JSONObject snapshot(String date, IpoOffering offering) throws Exception {
        return CalendarAgenda.create(timestamp(date), "QA-RUN", List.of(offering), List.of(), new JSONArray());
    }
    @Test public void allThreeOfferingDaysAndListingUseActualDates() throws Exception {
        JSONObject data = snapshot("2026-10-19", ipo());
        for (String date : List.of("2026-10-18", "2026-10-19", "2026-10-20")) {
            JSONArray day = CalendarAgenda.select(data, date, "IPO");
            assertEquals(date, 1, day.length());
            assertEquals("Penawaran terbuka", day.getJSONObject(0).getString("status"));
            assertEquals("Pesan", day.getJSONObject(0).getString("actionLabel"));
        }
        assertEquals(0, CalendarAgenda.select(data, "2026-10-17", "ALL").length());
        assertEquals(0, CalendarAgenda.select(data, "2026-10-21", "ALL").length());
        JSONObject listedDay = CalendarAgenda.select(data, "2026-10-23", "IPO").getJSONObject(0);
        assertTrue(listedDay.getString("title").startsWith("Pencatatan"));
        assertEquals("Lihat IPO", listedDay.getString("actionLabel"));
    }
    @Test public void statusComesFromLifecycleAndReadDoesNotChangeIt() throws Exception {
        IpoOffering ipo = ipo();
        assertEquals("Akan dibuka", snapshot("2026-10-17", ipo).getJSONArray("events").getJSONObject(0).getString("status"));
        assertEquals("Penawaran ditutup", snapshot("2026-10-21", ipo).getJSONArray("events").getJSONObject(0).getString("status"));
        assertFalse(ipo.isAllotted()); assertFalse(ipo.isDistributed());
        ipo.markAllotted();
        assertEquals("Penjatahan selesai", snapshot("2026-10-22", ipo).getJSONArray("events").getJSONObject(0).getString("status"));
        ipo.markDistributed();
        JSONObject data = snapshot("2026-10-23", ipo);
        for (int i=0;i<2;i++) {
            assertEquals("Tercatat", data.getJSONArray("events").getJSONObject(i).getString("status"));
            assertEquals("Lihat IPO", data.getJSONArray("events").getJSONObject(i).getString("actionLabel"));
        }
    }
    @Test public void crossCategoryOrderAndWibMidnightAreConsistent() throws Exception {
        CalendarEvent div = new CalendarEvent("div", LocalDate.parse("2026-10-17"), "Dividen", CalendarEvent.EventCategory.CORPORATE_ACTION, "NCLD", "Tanggal hak");
        CalendarEvent earnings = new CalendarEvent("earn", LocalDate.parse("2026-10-22"), "Laporan", CalendarEvent.EventCategory.EARNINGS_RELEASE, "NCLD", "Laporan game");
        JSONObject deposit = new JSONObject().put("id","qa-dep").put("bankName","Bank QA").put("principal","Rp 100")
                .put("maturityTimestamp",timestamp("2026-10-20")).put("isMatured",false).put("accruedInterest","Rp 1");
        JSONObject data = CalendarAgenda.create(timestamp("2026-10-19")-1,"QA",List.of(ipo()),List.of(earnings,div),new JSONArray().put(deposit));
        assertEquals("2026-10-18",data.getString("today"));
        JSONArray all=CalendarAgenda.select(data,null,"ALL");
        assertEquals(5,all.length());
        assertEquals("research:div",all.getJSONObject(0).getString("id"));
        assertEquals("deposit:qa-dep",all.getJSONObject(2).getString("id"));
        assertEquals("research:earn",all.getJSONObject(3).getString("id"));
        for (String category : List.of("DIV","DEP","EARN")) assertEquals(1,CalendarAgenda.select(data,null,category).length());
        assertEquals(0,CalendarAgenda.select(data,null,"MACRO").length());
    }
    @Test public void invalidSelectorsAreRejectedAndEmptyIsNotFailure() throws Exception {
        JSONObject empty = CalendarAgenda.create(timestamp("2026-10-19"),"QA",List.of(),List.of(),new JSONArray());
        assertTrue(empty.getBoolean("success"));
        assertEquals(0,CalendarAgenda.select(empty,null,"ALL").length());
        assertThrows(IllegalArgumentException.class,()->CalendarAgenda.select(empty,null,"UNKNOWN"));
        assertThrows(java.time.format.DateTimeParseException.class,()->CalendarAgenda.select(empty,"2026-02-30","ALL"));
    }
}
