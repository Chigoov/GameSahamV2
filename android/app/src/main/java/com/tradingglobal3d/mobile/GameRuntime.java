package com.tradingglobal3d.mobile;

import android.content.Context;
import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.HistoricalDatasetLoader;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.storage.SaveManager;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/** Activity and background job must share one economy and one save writer. */
final class GameRuntime {
    private static GameRuntime instance;
    static volatile boolean foreground;
    final TradingFacade facade;
    final TradingWebBridge bridge;
    final GameNotifications notifications;

    static synchronized GameRuntime get(Context context) throws Exception {
        if (instance == null) instance = new GameRuntime(context.getApplicationContext());
        return instance;
    }

    private GameRuntime(Context context) throws Exception {
        HistoricalDatasetLoader.setAssetSource(path -> context.getAssets().open(path));
        facade = new TradingFacade(SaveManager.forDirectory(context.getFilesDir()));
        facade.setDynamicDailyNewsEnabled(true);
        bridge = new TradingWebBridge(facade, null, () -> {
            try (InputStream input = context.getAssets().open("data/market_universe.json");
                 ByteArrayOutputStream contents = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                int length;
                while ((length = input.read(buffer)) != -1) contents.write(buffer, 0, length);
                facade.setCatalog(InstrumentCatalog.fromJsonString(new String(contents.toByteArray(), StandardCharsets.UTF_8)));
            } catch (Exception error) { throw new IllegalStateException("Katalog game gagal dimuat", error); }
        });
        notifications = new GameNotifications(context);
        facade.setNotificationCommitListener(() -> {
            try { if (notifications.optedIn()) notifications.observe(facade.getNotificationSnapshot(), foreground); }
            catch (Exception error) { notifications.reportFailure(error); }
        });
    }
}
