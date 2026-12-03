package com.tradingglobal3d.mobile;

import android.webkit.JavascriptInterface;
import com.sun.net.httpserver.HttpServer;
import com.tradingglobal3d.core.facade.TradingFacade;
import com.tradingglobal3d.core.market.HistoricalDatasetLoader;
import com.tradingglobal3d.core.market.InstrumentCatalog;
import com.tradingglobal3d.core.market.Instrument;
import com.tradingglobal3d.core.model.Account;
import com.tradingglobal3d.core.model.GameMode;
import com.tradingglobal3d.core.storage.SaveManager;
import org.json.JSONArray;
import org.json.JSONObject;
import java.lang.reflect.Method;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.Map;

/** Local-only browser harness: actual Java domain, isolated saves, never Android evidence. */
public final class WireQaServer {
    public static void main(String[] args) throws Exception {
        Path assets = Path.of(args[0]).toAbsolutePath().normalize();
        Path saves = Path.of(args[1]).toAbsolutePath().normalize();
        String savesNormalized = saves.toString().replace('\\','/');
        if (!savesNormalized.contains("/Artifacts/") || !savesNormalized.contains("qa-save")) throw new IllegalArgumentException("QA-only save required");
        Files.createDirectories(saves);
        HistoricalDatasetLoader.setAssetSource(path -> Files.newInputStream(assets.resolve(path)));
        SaveManager saveManager = SaveManager.forDirectory(saves.toFile());
        TradingFacade facade = new TradingFacade(saveManager);
        java.util.concurrent.atomic.AtomicLong clockOffset = new java.util.concurrent.atomic.AtomicLong();
        Long fixedEpochMs = Long.getLong("qa.fixedEpochMs");
        facade.setRealTimeClock(new java.time.Clock() {
            public java.time.ZoneId getZone() { return java.time.ZoneOffset.UTC; }
            public java.time.Clock withZone(java.time.ZoneId zone) { return this; }
            public java.time.Instant instant() { return java.time.Instant.ofEpochMilli(millis()); }
            public long millis() { return (fixedEpochMs == null ? System.currentTimeMillis() : fixedEpochMs) + clockOffset.get(); }
        });
        facade.setCatalog(InstrumentCatalog.fromJsonString(Files.readString(assets.resolve("data/market_universe.json"))));
        facade.setDynamicDailyNewsEnabled(true);
        String initialCapital = System.getProperty("qa.initialCapital");
        if (initialCapital != null && !saveManager.getSaveFile().exists() && !saveManager.getBackupFile().exists()) {
            facade.initializeNewGame(GameMode.INTERNAL_MARKET, new java.math.BigDecimal(initialCapital));
            facade.save();
        } else if (!facade.startOrResume() && !facade.hasPendingBackupRecoveryOffer()) {
            throw new IllegalStateException("QA save needs recovery; refusing reset");
        }
        if (!facade.hasPendingBackupRecoveryOffer() && Boolean.parseBoolean(System.getProperty("qa.startupLiquidity", "true")))
            facade.generateNpcLiquidity();
        TradingWebBridge bridge = new TradingWebBridge(facade);
        Map<String, Method> methods = new LinkedHashMap<>();
        for (Method method : TradingWebBridge.class.getDeclaredMethods()) {
            if (method.isAnnotationPresent(JavascriptInterface.class)) methods.put(method.getName(), method);
        }
        JSONObject platform = new JSONObject().put("platform", "QA Java host").put("nativeHost", false).put("testFixture", true)
            .put("label", "QA HOST JAVA — SAVE TERISOLASI — BUKAN ANDROID");
        String bridgeScript = "window.TradingNativeBridge={};for(const method of " + new JSONArray(methods.keySet()) + ")"
            + "TradingNativeBridge[method]=(...args)=>{const x=new XMLHttpRequest();x.open('POST','/qa-bridge',false);x.setRequestHeader('Content-Type','application/json');x.send(JSON.stringify({method,args}));if(x.status!==200)throw Error('QA bridge '+method+': '+x.responseText);return x.responseText;};"
            // ponytail: browsers block synchronous HTTP on page exit; native Android calls Java directly.
            + "window.addEventListener('pagehide',()=>navigator.sendBeacon('/qa-bridge',JSON.stringify({method:'onAppLifecycleChanged',args:[false]})));";
        int port = Integer.getInteger("qa.port", 8784);
        if (args.length >= 3) {
            try { port = Integer.parseInt(args[2]); } catch (Exception ignored) {}
        }
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.createContext("/", exchange -> {
            int status = 200;
            byte[] response;
            String mime = "application/json; charset=utf-8";
            try {
                String route = exchange.getRequestURI().getPath();
                if (route.equals("/qa-meta")) {
                    response = new JSONObject().put("platform", platform).put("methods", new JSONArray(methods.keySet())).toString().getBytes(StandardCharsets.UTF_8);
                } else if (route.equals("/qa-action")) {
                    if (!exchange.getRequestMethod().equals("POST")) throw new IllegalArgumentException("POST required");
                    JSONObject request = new JSONObject(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
                    String action = request.getString("action");
                    synchronized (facade) {
                        if ("advanceWorldSeconds".equals(action)) {
                            long seconds = request.getLong("seconds");
                            if (seconds < 0 || seconds > 31L * 86400) throw new IllegalArgumentException("QA interval out of range");
                            facade.advanceWorldSecondsForTest(seconds);
                            facade.save();
                            response = new JSONObject().put("success", true).put("timestamp", facade.getGameTimestamp()).toString().getBytes(StandardCharsets.UTF_8);
                        } else if ("reloadSave".equals(action)) {
                            response = new JSONObject().put("success", facade.load()).toString().getBytes(StandardCharsets.UTF_8);
                        } else if ("reconcileSave".equals(action)) {
                            response = new JSONObject().put("success", facade.reconcileAll()).toString().getBytes(StandardCharsets.UTF_8);
                        } else if ("offsetRealClock".equals(action)) {
                            long elapsed = request.getLong("elapsedMs");
                            if (elapsed < 0 || elapsed > 2592000000L) throw new IllegalArgumentException("QA elapsed out of range");
                            clockOffset.addAndGet(elapsed);
                            response = new JSONObject().put("success", true).put("offsetMs", clockOffset.get()).toString().getBytes(StandardCharsets.UTF_8);
                        } else if ("generateNpcLiquidity".equals(action)) {
                            facade.generateNpcLiquidity();
                            response = new JSONObject().put("success", true).toString().getBytes(StandardCharsets.UTF_8);
                        } else if ("advanceToTradingSession".equals(action)) {
                            facade.getClock().play();
                            facade.tick(1800);
                            response = new JSONObject().put("success", true).toString().getBytes(StandardCharsets.UTF_8);
                        } else if ("seedPortfolioManager".equals(action) || "seedLeverageEligibility".equals(action)) {
                            JSONObject career = facade.getCareerManager().exportState();
                            boolean leverage = "seedLeverageEligibility".equals(action);
                            career.put("rank", leverage ? "CHIEF_INVESTMENT_OFFICER" : "PORTFOLIO_MANAGER").put("days", 7).put("reputation", 80);
                            facade.getCareerManager().restoreState(career);
                            if (leverage) {
                                Instrument stock = facade.getCatalog().getById("IDX:BBCA");
                                stock.updatePrice(stock.getCurrentPrice(), Math.multiplyExact(stock.getLotSize(), 5000L));
                                facade.generateNpcLiquidity(); facade.save();
                            }
                            response = new JSONObject().put("success", true).put("fixture", leverage
                                    ? "QA synthetic career and daily-volume prerequisites; not market-volume evidence"
                                    : "QA synthetic career prerequisite").toString().getBytes(StandardCharsets.UTF_8);
                        } else if ("seedMarginCall".equals(action)) {
                            Account personal = facade.getPersonalAccount();
                            if (facade.getRiskService().getMarginDebt(personal.getId(), com.tradingglobal3d.core.model.Currency.IDR).isPositive())
                                throw new IllegalStateException("Margin fixture requires a fresh debt-free QA account");
                            facade.getCareerManager().restoreState(facade.getCareerManager().exportState().put("rank", "CHIEF_INVESTMENT_OFFICER"));
                            facade.takeMarginLoan(com.tradingglobal3d.core.model.Money.of(100000000, com.tradingglobal3d.core.model.Currency.IDR));
                            facade.getLedger().recordMutation("QA-DISTRESSED-HOLDING", personal, com.tradingglobal3d.core.economy.LedgerEntryType.TRADE_BUY,
                                    com.tradingglobal3d.core.model.Money.of(150000000, com.tradingglobal3d.core.model.Currency.IDR), false,
                                    facade.getGameTimestamp(), "QA synthetic distressed holding");
                            personal.addPosition(new com.tradingglobal3d.core.model.Position("BBCA", "IDX", com.tradingglobal3d.core.model.Currency.IDR,
                                    15000, new java.math.BigDecimal("10000"), new java.math.BigDecimal("10000")));
                            facade.getCatalog().getById("IDX:BBCA").updatePrice(com.tradingglobal3d.core.model.Money.of(9000, com.tradingglobal3d.core.model.Currency.IDR), 0);
                            facade.executeForcedLiquidation("BBCA"); facade.save();
                            response = new JSONObject().put("success", true).put("fixture", "QA synthetic distress; not player progression evidence").toString().getBytes(StandardCharsets.UTF_8);
                        } else if ("injectPosition".equals(action)) {
                            Account p = facade.getPersonalAccount();
                            Instrument inst = facade.getCatalog().getById(request.optString("instrumentId", "IDX:BBCA"));
                            p.addPosition(new com.tradingglobal3d.core.model.Position(inst.getTicker(), inst.getExchange().name(), inst.getCurrency(), 1000L, inst.getCurrentPrice().getAmount(), inst.getCurrentPrice().getAmount()));
                            facade.save();
                            response = new JSONObject().put("success", true).toString().getBytes(StandardCharsets.UTF_8);
                        } else {
                            throw new IllegalArgumentException("Unknown QA action: " + action);
                        }
                    }
                } else if (route.equals("/qa-bridge")) {
                    if (!exchange.getRequestMethod().equals("POST")) throw new IllegalArgumentException("POST required");
                    JSONObject request = new JSONObject(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
                    String name = request.getString("method");
                    Method method = methods.get(name);
                    if (method == null) throw new IllegalArgumentException("Not an exposed bridge method");
                    JSONArray supplied = request.getJSONArray("args");
                    Class<?>[] types = method.getParameterTypes();
                    if (supplied.length() != types.length) throw new IllegalArgumentException("Wrong argument count: " + name);
                    Object[] converted = new Object[types.length];
                    for (int i=0;i<types.length;i++) {
                        if (types[i] == String.class) converted[i] = supplied.isNull(i) ? null : supplied.getString(i);
                        else if (types[i] == boolean.class) converted[i] = supplied.getBoolean(i);
                        else if (types[i] == int.class) converted[i] = supplied.getInt(i);
                        else if (types[i] == long.class) converted[i] = supplied.getLong(i);
                        else throw new IllegalArgumentException("Unsupported bridge parameter");
                    }
                    // Clock status/ack must not wait behind the domain worker's catchup lock.
                    if (name.equals("beginClockSync") || name.equals("getClockSyncStatus")) {
                        response = ((String) method.invoke(bridge, converted)).getBytes(StandardCharsets.UTF_8);
                    } else synchronized (facade) {
                        String result = name.equals("getPlatformInfo") ? platform.toString() : (String)method.invoke(bridge, converted);
                        response = result.getBytes(StandardCharsets.UTF_8);
                    }
                } else if (route.equals("/browser-bridge.js")) {
                    response = bridgeScript.getBytes(StandardCharsets.UTF_8); mime = "text/javascript; charset=utf-8";
                } else {
                    Path web = assets.resolve("www");
                    Path file = web.resolve(route.equals("/") ? "index.html" : route.substring(1)).normalize();
                    if (!file.startsWith(web) || !Files.isRegularFile(file)) throw new IllegalArgumentException("Not found");
                    response = Files.readAllBytes(file);
                    String filename = file.getFileName().toString();
                    if (filename.equals("index.html")) {
                        String textScale = "qaTextScale=200".equals(exchange.getRequestURI().getQuery())
                                ? "<style>html{font-size:200% !important}</style>" : "";
                        response = new String(response, StandardCharsets.UTF_8).replace("</head>", textScale + "<script src=\"/browser-bridge.js\"></script></head>").getBytes(StandardCharsets.UTF_8);
                    }
                    mime = filename.endsWith(".js") ? "text/javascript; charset=utf-8"
                            : filename.endsWith(".css") ? "text/css; charset=utf-8"
                            : filename.endsWith(".ttf") ? "font/ttf"
                            : filename.endsWith(".m4a") ? "audio/mp4"
                            : filename.endsWith(".svg") ? "image/svg+xml"
                            : filename.endsWith(".png") ? "image/png"
                            : filename.endsWith(".jpg") || filename.endsWith(".jpeg") ? "image/jpeg"
                            : filename.endsWith(".webp") ? "image/webp" : "text/html; charset=utf-8";
                }
            } catch (Error error) {
                error.printStackTrace(System.err);
                throw error;
            } catch (Exception error) {
                status = 400;
                Throwable cause = error.getCause() == null ? error : error.getCause();
                response = new JSONObject().put("success", false).put("message", cause.toString()).toString().getBytes(StandardCharsets.UTF_8);
                cause.printStackTrace();
            }
            exchange.getResponseHeaders().set("Content-Type", mime);
            exchange.sendResponseHeaders(status, response.length);
            exchange.getResponseBody().write(response); exchange.close();
        });
        server.start();
        System.out.println("QA Java domain http://127.0.0.1:" + port + "; " + methods.size() + " exposed APIs; isolated save " + saves);
    }
}
