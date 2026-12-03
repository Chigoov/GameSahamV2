package com.tradingglobal3d.mobile;

import android.content.Context;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.view.View;
import android.view.ViewGroup;
import android.widget.BaseAdapter;
import android.widget.Button;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;
import com.tradingglobal3d.core.research.CalendarAgenda;
import org.json.JSONArray;
import org.json.JSONObject;
import java.time.LocalDate;
import java.time.format.DateTimeFormatter;
import java.util.Locale;
import java.util.function.Consumer;

/** Native presentation of the same immutable agenda JSON used by WebView. */
public final class NativeCalendarView extends LinearLayout {
    private static final int BG=Color.rgb(15,23,22), SURFACE=Color.rgb(26,36,33), TEXT=Color.rgb(239,245,241),
            MUTED=Color.rgb(185,203,193), ACCENT=Color.rgb(65,211,157);
    private final Consumer<String> action;
    private final Runnable retry;
    private final LinearLayout days, categories;
    private final TextView dateTitle, status;
    private final Button byDay, allDays;
    private final AgendaAdapter adapter = new AgendaAdapter();
    private final DateTimeFormatter dates=DateTimeFormatter.ofPattern("d MMM uuuu",Locale.forLanguageTag("id-ID"));
    private final DateTimeFormatter weekdays=DateTimeFormatter.ofPattern("EEE",Locale.forLanguageTag("id-ID"));
    private String daysSignature;
    private JSONObject snapshot;
    private String category="ALL";
    private LocalDate selectedDate;
    private boolean showAll;
    private String refreshError;

    public NativeCalendarView(Context context, Consumer<String> action, Runnable retry) {
        super(context); this.action=action; this.retry=retry;
        setOrientation(VERTICAL); setBackgroundColor(BG); setPadding(dp(12),dp(8),dp(12),0);
        LinearLayout modes=row();
        byDay=button("Pilih Hari",()->{showAll=false;render();});
        allDays=button("Urutkan Semua Hari",()->{showAll=true;render();});
        modes.addView(byDay,new LayoutParams(0,LayoutParams.WRAP_CONTENT,1));
        modes.addView(allDays,new LayoutParams(0,LayoutParams.WRAP_CONTENT,1)); addView(modes);
        days=row(); addView(scroll(days));
        for(int offset=-1;offset<=4;offset++) {
            final int selected=offset;
            days.addView(button("",()->{
                if (snapshot != null) selectedDate = LocalDate.parse(snapshot.optString("today")).plusDays(selected);
                render();
            }));
        }
        categories=row(); addView(scroll(categories));
        String[][] labels={{"ALL","Semua"},{"IPO","IPO"},{"DIV","Dividen"},{"DEP","Bank"},{"EARN","Laporan"},{"MACRO","Makro"}};
        for(String[] label:labels) {
            Button b=button(label[1],()->{category=label[0];render();}); b.setTag(label[0]); categories.addView(b);
        }
        dateTitle=text(16,true); dateTitle.setPadding(dp(4),dp(10),dp(4),dp(8)); addView(dateTitle);
        status=text(14,false); status.setPadding(dp(8),dp(12),dp(8),dp(12)); status.setText("Memuat kalender…");
        status.setOnClickListener(v->retry.run()); addView(status);
        ListView list=new ListView(context); list.setAdapter(adapter); list.setDividerHeight(dp(8));
        list.setDivider(new android.graphics.drawable.ColorDrawable(BG));
        addView(list,new LayoutParams(LayoutParams.MATCH_PARENT,0,1));
    }

    public void setSnapshot(JSONObject data) {
        if(!data.optBoolean("success") || !data.has("events")) throw new IllegalArgumentException("Agenda tidak valid");
        snapshot=data; daysSignature=null; refreshError=null; render();
    }
    public void showError(String message) {
        refreshError=message==null||message.isBlank()?"Kalender belum dapat diperbarui":message;
        status.setText(refreshError+" · Ketuk untuk mencoba lagi"); status.setVisibility(VISIBLE);
        // Keep the last readable agenda when a later refresh fails.
    }
    private void render() {
        if(snapshot==null) return;
        try {
            LocalDate today=LocalDate.parse(snapshot.getString("today"));
            if (selectedDate == null) selectedDate = today;
            byDay.setSelected(!showAll); allDays.setSelected(showAll); tint(byDay); tint(allDays);
            days.setVisibility(showAll?GONE:VISIBLE);
            String nextDaysSignature=today+category;
            boolean refreshDays=!nextDaysSignature.equals(daysSignature);
            for(int offset=-1;offset<=4;offset++) {
                Button day=(Button)days.getChildAt(offset+1);
                if(refreshDays) {
                    LocalDate date=today.plusDays(offset);
                    String label=offset==-1?"Kemarin":offset==0?"Hari ini":offset==1?"Besok":date.format(weekdays);
                    boolean hasEvent=CalendarAgenda.select(snapshot,date.toString(),category).length()>0;
                    String text=label+"\n"+date.getDayOfMonth()+(hasEvent?" •":"");
                    if(!text.contentEquals(day.getText())) day.setText(text);
                    day.setContentDescription(label+", "+date.format(dates)+(hasEvent?", ada agenda":", tidak ada agenda"));
                }
                day.setSelected(today.plusDays(offset).equals(selectedDate)); tint(day);
            }
            daysSignature=nextDaysSignature;
            for(int i=0;i<categories.getChildCount();i++) {
                Button b=(Button)categories.getChildAt(i);b.setSelected(category.equals(b.getTag()));tint(b);
            }
            LocalDate selected=selectedDate;
            dateTitle.setText(showAll?"Seluruh agenda · urut tanggal":"Agenda · "+selected.format(dates));
            adapter.events=CalendarAgenda.select(snapshot,showAll?null:selected.toString(),category);
            adapter.date=showAll?null:selected.toString();adapter.today=today.toString();
            adapter.notifyDataSetChanged();
            status.setText(refreshError!=null?refreshError+" · Ketuk untuk mencoba lagi":"Tidak ada agenda untuk kategori dan tanggal yang dipilih.");
            status.setVisibility(refreshError!=null||adapter.events.length()==0?VISIBLE:GONE);
        } catch(Exception error) { showError("Kalender belum dapat ditampilkan"); }
    }

    private final class AgendaAdapter extends BaseAdapter {
        JSONArray events=new JSONArray(); String date,today;
        @Override public int getCount(){return events.length();}
        @Override public Object getItem(int position){return events.optJSONObject(position);}
        @Override public long getItemId(int position){return position;}
        @Override public View getView(int position, View recycled, ViewGroup parent) {
            LinearLayout card;
            if(recycled instanceof LinearLayout) card=(LinearLayout)recycled;
            else {
                card=new LinearLayout(getContext());card.setOrientation(VERTICAL);card.setPadding(dp(12),dp(10),dp(12),dp(10));
                GradientDrawable background=new GradientDrawable();background.setColor(SURFACE);background.setCornerRadius(dp(8));
                card.setBackground(background);
                card.addView(text(16,true));card.addView(text(13,false));card.addView(text(13,false));
                card.addView(button("",()->{}));
            }
            JSONObject event=events.optJSONObject(position);
            String first=event.optString("startDate"), last=event.optString("endDate");
            ((TextView)card.getChildAt(0)).setText(event.optString("title"));
            ((TextView)card.getChildAt(1)).setText(LocalDate.parse(first).format(dates)
                    +(last.equals(first)?"":"–"+LocalDate.parse(last).format(dates))+" · "+event.optString("status"));
            ((TextView)card.getChildAt(2)).setText(event.optString("details"));
            Button button=(Button)card.getChildAt(3);
            String destination=event.optString("action");button.setVisibility(destination.isEmpty()?GONE:VISIBLE);
            button.setText(destination.equals("IPO")&&date!=null&&!date.equals(today)?"Lihat IPO":event.optString("actionLabel"));
            button.setOnClickListener(v->{
                if ("EARNINGS".equals(destination)) {
                    button.requestFocus();
                    action.accept("EARNINGS:" + event.optString("releaseId"));
                } else action.accept(destination);
            });
            return card;
        }
    }
    private LinearLayout row(){LinearLayout r=new LinearLayout(getContext());r.setOrientation(HORIZONTAL);return r;}
    private HorizontalScrollView scroll(LinearLayout contents){HorizontalScrollView s=new HorizontalScrollView(getContext());s.setHorizontalScrollBarEnabled(false);s.addView(contents);return s;}
    private TextView text(int size,boolean bold){TextView t=new TextView(getContext());t.setTextSize(size);t.setTextColor(bold?TEXT:MUTED);if(bold)t.setTypeface(null,Typeface.BOLD);return t;}
    private Button button(String label,Runnable click){Button b=new Button(getContext());b.setText(label);b.setTextSize(13);b.setAllCaps(false);b.setMinHeight(dp(48));b.setMinimumHeight(dp(48));b.setPadding(dp(12),dp(8),dp(12),dp(8));b.setOnClickListener(v->click.run());tint(b);return b;}
    private void tint(Button b){
        int text=b.isSelected()?BG:TEXT, background=b.isSelected()?ACCENT:SURFACE;
        if(b.getCurrentTextColor()!=text)b.setTextColor(text);
        android.content.res.ColorStateList tint=b.getBackgroundTintList();
        if (tint == null || tint.getDefaultColor() != background) {
            int pressed = b.isSelected() ? Color.rgb(104, 228, 180) : Color.rgb(56, 72, 65);
            b.setBackgroundTintList(new android.content.res.ColorStateList(
                    new int[][] { { android.R.attr.state_pressed }, {} }, new int[] { pressed, background }));
        }
    }
    private int dp(int value){return Math.round(value*getResources().getDisplayMetrics().density);}
}
