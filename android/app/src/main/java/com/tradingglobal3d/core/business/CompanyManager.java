package com.tradingglobal3d.core.business;

import com.tradingglobal3d.core.economy.EconomyLedger;
import com.tradingglobal3d.core.economy.LedgerEntryType;
import com.tradingglobal3d.core.loans.LoanContract;
import com.tradingglobal3d.core.model.Account;
import com.tradingglobal3d.core.model.AccountType;
import com.tradingglobal3d.core.model.Currency;
import com.tradingglobal3d.core.model.Money;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.math.BigDecimal;
import java.util.*;

/**
 * Pengelola Portofolio Perusahaan Operasional & Eksekutif (Empire Management).
 * Menegakkan pemisahan kas personal, transfer modal eksplisit, pembayaran payroll otomatis,
 * dan pembukuan pendapatan harian.
 */
public final class CompanyManager {
    private final Map<String, OperatingCompany> companies = new LinkedHashMap<>();
    private static final Set<String> HOLDING_SECTORS = new LinkedHashSet<>(Arrays.asList("FINANCIAL", "ENERGY", "CONSUMER", "TECHNOLOGY"));
    private static final class HoldingGroup {
        final String id, name;
        final Map<String, String> subsidiaries;
        HoldingGroup(String id, String name, Map<String, String> subsidiaries) {
            this.id = id; this.name = name; this.subsidiaries = new LinkedHashMap<>(subsidiaries);
        }
    }
    private final Map<String, HoldingGroup> holdings = new LinkedHashMap<>();
    private final Map<String, String> holdingByCompany = new HashMap<>();

    public Collection<OperatingCompany> getAllCompanies() {
        return Collections.unmodifiableCollection(companies.values());
    }

    public OperatingCompany getCompany(String companyId) {
        return companies.get(companyId);
    }

    public synchronized boolean belongsToHolding(String companyId) {
        return holdingByCompany.containsKey(companyId);
    }

    public synchronized boolean isInsolventAccount(String accountId) {
        return companies.values().stream().anyMatch(company -> company.getAccountId().equals(accountId) && !company.isOperating());
    }

    public synchronized int applySupplyChainCrisis() {
        int affected = 0;
        for (OperatingCompany company : companies.values()) {
            if (!company.isOperating()) continue;
            String sector = company.getSectorModel();
            if (sector.equals("MANUFAKTUR") || sector.equals("RITEL") || sector.equals("ENERGY")) {
                company.applySupplyChainCrisis();
                affected++;
            }
        }
        return affected;
    }

    public synchronized void reset() {
        companies.clear();
        holdings.clear();
        holdingByCompany.clear();
    }

    public synchronized OperatingCompany foundCompany(
            String companyId,
            String name,
            String sector,
            Account personalAccount,
            Money initialCapital,
            EconomyLedger ledger,
            Map<String, Account> allAccounts,
            long timestamp) {

        if (companyId == null || companyId.trim().isEmpty() || name == null || name.trim().isEmpty()
                || sector == null || sector.trim().isEmpty()) throw new IllegalArgumentException("Identitas perusahaan wajib diisi");
        if (initialCapital.getCurrency() != Currency.IDR) throw new IllegalArgumentException("Modal perusahaan wajib IDR");
        if (allAccounts.containsKey("ACC-" + companyId)) throw new IllegalArgumentException("Akun perusahaan sudah ada");
        if (companies.containsKey(companyId)) {
            throw new IllegalArgumentException("Perusahaan dengan ID " + companyId + " sudah ada");
        }
        if (initialCapital.isLessThan(Money.of(25_000_000, Currency.IDR))) {
            throw new IllegalArgumentException("Modal pendirian perusahaan operasional minimal Rp 25.000.000");
        }
        if (personalAccount.getAvailableCash(Currency.IDR).isLessThan(initialCapital)) {
            throw new IllegalStateException("Kas pribadi tidak mencukupi untuk modal pendirian perusahaan");
        }

        // 1. Buat akun perusahaan terpisah
        String accountId = "ACC-" + companyId;
        Account companyAccount = new Account(accountId, "Perusahaan: " + name, AccountType.COMPANY, null);
        allAccounts.put(accountId, companyAccount);

        // 2. Transfer modal awal dari personal ke perusahaan
        ledger.recordMutation(
                "CAP-INJECT-" + companyId + "-" + timestamp,
                personalAccount,
                LedgerEntryType.COMPANY_CAPITAL_INJECTION,
                initialCapital,
                false,
                timestamp,
                "Penyertaan modal pendirian perusahaan " + name
        );
        ledger.recordMutation(
                "CAP-RECEIVE-" + companyId + "-" + timestamp,
                companyAccount,
                LedgerEntryType.COMPANY_CAPITAL_INJECTION,
                initialCapital,
                true,
                timestamp,
                "Penerimaan modal awal perusahaan " + name
        );

        // 3. Buat entitas perusahaan dan rekrut CEO awal
        OperatingCompany company = foundingCompany(companyId, name, sector);
        companies.put(companyId, company);

        return company;
    }

    private static OperatingCompany foundingCompany(String id, String name, String sector) {
        OperatingCompany company = new OperatingCompany(id, name, sector, "ACC-" + id, 1);
        company.addEmployee(new Employee("EMP-" + id + "-CEO", "Direktur Utama " + name, Employee.Role.CEO, 1));
        return company;
    }

    public synchronized JSONObject previewFoundCompany(String id, String sector, Money capital, Account personal,
            long day, double macroMultiplier) throws JSONException {
        if (id == null || id.isBlank() || sector == null || sector.isBlank())
            throw new IllegalArgumentException("Identitas dan sektor perusahaan wajib diisi");
        if (capital.getCurrency() != Currency.IDR || capital.isLessThan(Money.of(25_000_000, Currency.IDR)))
            throw new IllegalArgumentException("Modal pendirian perusahaan operasional minimal Rp 25.000.000");
        OperatingCompany company = foundingCompany(id, id, sector);
        Money payroll = company.calculateDailyPayroll();
        Money operations = company.calculateDailyOperatingCost();
        Money dailyFixedCost = payroll.add(operations);
        Money firstRevenue = company.calculateDailyRevenue(day, macroMultiplier);
        Money cash = capital;
        int firstShortfall = 0;
        // With a full payroll and operating budget, realized cashflow equals this operating forecast.
        for (int i = 0; i < 30; i++) {
            if (cash.isLessThan(dailyFixedCost)) { firstShortfall = i + 1; break; }
            cash = cash.subtract(dailyFixedCost).add(company.calculateDailyRevenue(day + i, macroMultiplier));
        }
        Money remainingPersonal = personal.getAvailableCash(Currency.IDR).subtract(capital);
        return new JSONObject().put("success", true).put("capital", capital.getAmount())
                .put("personalAfterTransfer", remainingPersonal.getAmount()).put("affordable", !remainingPersonal.isNegative())
                .put("payroll", payroll.getAmount()).put("operations", operations.getAmount())
                .put("dailyFixedCost", dailyFixedCost.getAmount()).put("firstRevenue", firstRevenue.getAmount())
                .put("firstNet", firstRevenue.subtract(dailyFixedCost).getAmount())
                .put("firstShortfallDay", firstShortfall == 0 ? JSONObject.NULL : firstShortfall);
    }

    public synchronized void transferCapital(
            String companyId,
            boolean fromPersonalToCompany,
            Account personalAccount,
            Account companyAccount,
            Money amount,
            EconomyLedger ledger,
            long timestamp) {

        OperatingCompany company = requireOperatingCompany(companyId);
        if (!company.getAccountId().equals(companyAccount.getId())
                || companyAccount.getType() != AccountType.COMPANY || personalAccount.getType() != AccountType.PERSONAL)
            throw new IllegalArgumentException("Akun transfer tidak sesuai perusahaan");
        if (amount.getCurrency() != Currency.IDR || !amount.isPositive()) throw new IllegalArgumentException("Nominal transfer wajib IDR positif");

        if (fromPersonalToCompany) {
            if (personalAccount.getAvailableCash(amount.getCurrency()).isLessThan(amount)) {
                throw new IllegalStateException("Kas pribadi tidak mencukupi untuk transfer ke perusahaan");
            }
            ledger.recordMutation(
                    "TRF-TO-COMP-" + System.nanoTime(),
                    personalAccount,
                    LedgerEntryType.COMPANY_CAPITAL_INJECTION,
                    amount,
                    false,
                    timestamp,
                    "Injeksi modal ke perusahaan " + companyId
            );
            ledger.recordMutation(
                    "TRF-REC-COMP-" + System.nanoTime(),
                    companyAccount,
                    LedgerEntryType.COMPANY_CAPITAL_INJECTION,
                    amount,
                    true,
                    timestamp,
                    "Penerimaan injeksi modal perusahaan " + companyId
            );
            settlePayrollArrears(companyAccount, company, ledger, timestamp);
        } else {
            if (companyAccount.getAvailableCash(Currency.IDR).subtract(amount).isLessThan(company.getPayrollArrears()))
                throw new IllegalStateException("Kas perusahaan terkunci untuk tunggakan gaji");
            if (companyAccount.getAvailableCash(amount.getCurrency()).isLessThan(amount)) {
                throw new IllegalStateException("Kas perusahaan tidak mencukupi untuk penarikan dividen modal");
            }
            ledger.recordMutation(
                    "DIV-FROM-COMP-" + System.nanoTime(),
                    companyAccount,
                    LedgerEntryType.COMPANY_CAPITAL_WITHDRAWAL,
                    amount,
                    false,
                    timestamp,
                    "Penarikan hasil usaha perusahaan " + companyId
            );
            ledger.recordMutation(
                    "DIV-REC-PERS-" + System.nanoTime(),
                    personalAccount,
                    LedgerEntryType.COMPANY_CAPITAL_WITHDRAWAL,
                    amount,
                    true,
                    timestamp,
                    "Penerimaan dividen usaha dari " + companyId
            );
        }
    }

    public static String resolveHoldingSector(OperatingCompany company) {
        if (company == null) return null;
        String raw = company.getSector().trim().toUpperCase(Locale.ROOT);
        if (HOLDING_SECTORS.contains(raw)) return raw;
        String model = company.getSectorModel().trim().toUpperCase(Locale.ROOT);
        if (HOLDING_SECTORS.contains(model)) return model;
        if (raw.contains("FINANC") || raw.contains("KEUANGAN") || raw.contains("JASA") || raw.contains("BANK")) return "FINANCIAL";
        if (raw.contains("ENERG")) return "ENERGY";
        if (raw.contains("CONSUM") || raw.contains("KONSUM") || raw.contains("RITEL") || raw.contains("MANUFAKTUR")) return "CONSUMER";
        if (raw.contains("TECH") || raw.contains("TEKNO") || raw.contains("DIGITAL")) return "TECHNOLOGY";
        return raw;
    }

    public synchronized JSONObject createHoldingCompany(String holdingId, String holdingName, JSONArray subsidiaries)
            throws JSONException {
        if (holdingId == null || holdingId.trim().isEmpty() || holdingName == null || holdingName.trim().isEmpty())
            throw new IllegalArgumentException("Identitas holding wajib diisi");
        if (holdings.containsKey(holdingId)) throw new IllegalArgumentException("Holding sudah ada");
        if (subsidiaries == null || subsidiaries.length() != HOLDING_SECTORS.size())
            throw new IllegalArgumentException("Holding wajib membawahi empat anak usaha dari sektor yang berbeda");
        Map<String, String> staged = new LinkedHashMap<>();
        Set<String> seenCompanies = new HashSet<>();
        for (int i = 0; i < subsidiaries.length(); i++) {
            JSONObject entry = subsidiaries.getJSONObject(i);
            String sector = entry.getString("sector").trim().toUpperCase(Locale.ROOT);
            String companyId = entry.getString("companyId").trim();
            if (!HOLDING_SECTORS.contains(sector) || staged.containsKey(sector))
                throw new IllegalArgumentException("Sektor holding tidak valid atau berulang: " + sector);
            OperatingCompany company = companies.get(companyId);
            if (company == null || !company.isOperating() || !seenCompanies.add(companyId) || holdingByCompany.containsKey(companyId))
                throw new IllegalArgumentException("Anak usaha holding tidak dikenal, duplikat, atau sudah berada dalam holding");
            String canonicalSector = resolveHoldingSector(company);
            if (!sector.equalsIgnoreCase(canonicalSector)) {
                throw new IllegalArgumentException("Sektor riil perusahaan " + company.getName() + " (" + canonicalSector + ") tidak cocok dengan sektor holding yang diajukan (" + sector + ")");
            }
            staged.put(sector, companyId);
        }
        HoldingGroup group = new HoldingGroup(holdingId, holdingName.trim(), staged);
        holdings.put(holdingId, group);
        for (String companyId : staged.values()) holdingByCompany.put(companyId, holdingId);
        return toHoldingJson(group);
    }

    public synchronized JSONObject transferHoldingCapital(String holdingId, String fromCompanyId, String toCompanyId,
            Money amount, String transferType, Map<String, Account> allAccounts, EconomyLedger ledger,
            long timestamp, String requestId) throws JSONException {
        HoldingGroup group = holdings.get(holdingId);
        if (group == null) throw new IllegalArgumentException("Holding tidak ditemukan");
        if (fromCompanyId == null || toCompanyId == null || fromCompanyId.equals(toCompanyId)
                || !group.subsidiaries.containsValue(fromCompanyId) || !group.subsidiaries.containsValue(toCompanyId))
            throw new IllegalArgumentException("Kedua perusahaan harus anak usaha berbeda dalam holding yang sama");
        if (!"CAPITAL_INJECTION".equals(transferType) && !"DIVIDEND".equals(transferType))
            throw new IllegalArgumentException("Jenis transfer holding tidak dikenal");
        if (requestId == null || requestId.trim().isEmpty() || requestId.length() > 120)
            throw new IllegalArgumentException("ID transfer holding tidak valid");
        if (amount == null || amount.getCurrency() != Currency.IDR || !amount.isPositive())
            throw new IllegalArgumentException("Transfer holding wajib IDR positif");
        String debitId = "HOLDING-" + requestId + "-DEBIT";
        String creditId = "HOLDING-" + requestId + "-CREDIT";
        boolean debitDone = ledger.isRequestProcessed(debitId);
        boolean creditDone = ledger.isRequestProcessed(creditId);
        OperatingCompany from = companies.get(fromCompanyId), to = companies.get(toCompanyId);
        Account fromAccount = allAccounts.get(from.getAccountId()), toAccount = allAccounts.get(to.getAccountId());
        if (fromAccount == null || toAccount == null) throw new IllegalStateException("Akun anak usaha holding tidak tersedia");

        if (debitDone || creditDone) {
            if (debitDone && creditDone) {
                com.tradingglobal3d.core.economy.LedgerEntry debitEntry = ledger.getProcessedEntry(debitId);
                com.tradingglobal3d.core.economy.LedgerEntry creditEntry = ledger.getProcessedEntry(creditId);
                LedgerEntryType expectedType = "DIVIDEND".equals(transferType)
                        ? LedgerEntryType.COMPANY_CAPITAL_WITHDRAWAL : LedgerEntryType.COMPANY_CAPITAL_INJECTION;
                if (debitEntry == null || creditEntry == null
                        || !debitEntry.getAccountId().equals(fromAccount.getId())
                        || !creditEntry.getAccountId().equals(toAccount.getId())
                        || debitEntry.getType() != expectedType
                        || !debitEntry.getAmount().equals(amount)) {
                    throw new IllegalArgumentException("Payload retry transfer holding berbeda dari transaksi yang sudah tercatat dengan requestId: " + requestId);
                }
                return new JSONObject().put("success", true).put("alreadyProcessed", true)
                        .put("holdingId", holdingId).put("amount", debitEntry.getAmount().format()).put("transferType", transferType)
                        .put("fromCompanyId", fromCompanyId).put("toCompanyId", toCompanyId);
            }
            throw new IllegalStateException("Receipt transfer holding tidak lengkap; perlu rekonsiliasi sebelum retry");
        }
        Money reserve = from.getPayrollArrears().add(from.calculateDailyPayroll()).add(from.calculateDailyOperatingCost());
        if (fromAccount.getAvailableCash(Currency.IDR).subtract(amount).isLessThan(reserve))
            throw new IllegalStateException("Transfer akan mengurangi cadangan payroll atau biaya operasi satu hari");
        LedgerEntryType type = "DIVIDEND".equals(transferType)
                ? LedgerEntryType.COMPANY_CAPITAL_WITHDRAWAL : LedgerEntryType.COMPANY_CAPITAL_INJECTION;
        String movement = "DIVIDEND".equals(transferType) ? "dividen" : "injeksi modal";
        ledger.recordMutation(debitId, fromAccount, type, amount, false, timestamp,
                movement + " internal dari " + from.getName() + " ke " + to.getName() + " tanpa pajak bursa");
        ledger.recordMutation(creditId, toAccount, type, amount, true, timestamp,
                "Penerimaan " + movement + " internal ke " + to.getName() + " dari " + from.getName() + " tanpa pajak bursa");
        return new JSONObject().put("success", true).put("alreadyProcessed", false).put("holdingId", holdingId)
                .put("amount", amount.format()).put("transferType", transferType)
                .put("fromCompanyId", fromCompanyId).put("toCompanyId", toCompanyId);
    }

    public synchronized JSONArray getHoldingCompaniesJson() throws JSONException {
        JSONArray result = new JSONArray();
        for (HoldingGroup group : holdings.values()) result.put(toHoldingJson(group));
        return result;
    }

    public synchronized JSONArray exportHoldingState() throws JSONException {
        JSONArray result = new JSONArray();
        for (HoldingGroup group : holdings.values()) result.put(toHoldingJson(group));
        return result;
    }

    public synchronized void restoreHoldingState(JSONArray saved) throws JSONException {
        Map<String, HoldingGroup> stagedHoldings = new LinkedHashMap<>();
        Map<String, String> stagedMembership = new HashMap<>();
        if (saved != null) for (int i = 0; i < saved.length(); i++) {
            JSONObject item = saved.getJSONObject(i);
            String id = item.getString("holdingId"), name = item.getString("holdingName");
            JSONArray subs = item.getJSONArray("subsidiaries");
            if (id.trim().isEmpty() || stagedHoldings.containsKey(id) || subs.length() != HOLDING_SECTORS.size())
                throw new IllegalArgumentException("State holding tidak valid atau duplikat");
            Map<String, String> members = new LinkedHashMap<>();
            for (int j = 0; j < subs.length(); j++) {
                JSONObject sub = subs.getJSONObject(j);
                String sector = sub.getString("sector"), companyId = sub.getString("companyId");
                if (!HOLDING_SECTORS.contains(sector) || !companies.containsKey(companyId)
                        || members.put(sector, companyId) != null || stagedMembership.put(companyId, id) != null)
                    throw new IllegalArgumentException("Keanggotaan anak usaha holding save tidak valid");
            }
            if (members.size() != HOLDING_SECTORS.size()) throw new IllegalArgumentException("Holding tidak terdiversifikasi");
            stagedHoldings.put(id, new HoldingGroup(id, name, members));
        }
        holdings.clear(); holdings.putAll(stagedHoldings);
        holdingByCompany.clear(); holdingByCompany.putAll(stagedMembership);
    }

    private JSONObject toHoldingJson(HoldingGroup group) throws JSONException {
        JSONArray subsidiaries = new JSONArray();
        for (Map.Entry<String, String> entry : group.subsidiaries.entrySet()) {
            OperatingCompany company = companies.get(entry.getValue());
            subsidiaries.put(new JSONObject().put("sector", entry.getKey()).put("companyId", company.getId())
                    .put("companyName", company.getName()).put("accountId", company.getAccountId()));
        }
        return new JSONObject().put("holdingId", group.id).put("holdingName", group.name).put("subsidiaries", subsidiaries);
    }

    public static Money getMonthlySectorPie(String sectorModel, int macroIndex) {
        long base = 20_000_000_000_000L;
        if ("ENERGY".equalsIgnoreCase(sectorModel) || "ENERGI".equalsIgnoreCase(sectorModel)) base = 25_000_000_000_000L;
        else if ("MANUFAKTUR".equalsIgnoreCase(sectorModel)) base = 20_000_000_000_000L;
        else if ("RITEL".equalsIgnoreCase(sectorModel)) base = 15_000_000_000_000L;
        else if ("JASA".equalsIgnoreCase(sectorModel)) base = 30_000_000_000_000L;

        double mult = 1.0 + (macroIndex - 5) * 0.075;
        BigDecimal amount = BigDecimal.valueOf(base).multiply(BigDecimal.valueOf(mult)).setScale(0, java.math.RoundingMode.HALF_UP);
        return new Money(amount, Currency.IDR);
    }

    public synchronized void processDailyOperations(
            Account companyAccount,
            OperatingCompany company,
            EconomyLedger ledger,
            long timestamp) {
        processDailyOperations(companyAccount, company, ledger, timestamp, 1.0);
    }

    public synchronized void processDailyOperations(
            Account companyAccount,
            OperatingCompany company,
            EconomyLedger ledger,
            long timestamp,
            double macroMultiplier) {

        if (companies.get(company.getId()) != company || !company.getAccountId().equals(companyAccount.getId()))
            throw new IllegalArgumentException("Perusahaan/akun operasional tidak sesuai");
        if (!company.isOperating()) return;
        long day = java.time.Instant.ofEpochMilli(timestamp).atOffset(java.time.ZoneOffset.ofHours(7)).toLocalDate().toEpochDay();
        if (day <= company.getLastOperationsDay()) return;

        Money payroll = company.calculateDailyPayroll();
        company.accruePayroll(payroll, timestamp);
        Money payrollPaid = settlePayrollArrears(companyAccount, company, ledger, timestamp);
        Money requiredCost = company.calculateDailyOperatingCost();
        Money paidCost = minimum(companyAccount.getAvailableCash(Currency.IDR), requiredCost);
        if (paidCost.isPositive()) ledger.recordMutation("COMP-OPS-" + company.getId() + "-" + day,
                companyAccount, LedgerEntryType.TRANSACTION_FEE, paidCost, false, timestamp,
                "Biaya operasional perusahaan " + company.getName());
        Money revenue = company.calculateDailyRevenue(day, macroMultiplier);
        if (company.getPayrollArrears().isPositive()) revenue = revenue.multiply(0.5);
        // Unfunded operations stop; partial funding only produces its paid fraction, without hidden free costs.
        revenue = revenue.multiply(paidCost.getAmount().divide(requiredCost.getAmount(), 12, java.math.RoundingMode.DOWN));
        if (revenue.isPositive()) ledger.recordMutation("REV-" + company.getId() + "-" + day,
                companyAccount, LedgerEntryType.COMPANY_REVENUE, revenue, true, timestamp,
                "Pendapatan operasional harian " + company.getName());
        company.completeOperations(day, revenue, paidCost, payrollPaid);
    }

    private static Money minimum(Money first, Money second) { return first.isLessThan(second) ? first : second; }

    private record InsolvencyClaim(LoanContract loan, Money due) {}
    private record InsolvencyShare(InsolvencyClaim claim, Money payment, BigDecimal remainder) {}

    public synchronized void settleRealizedInsolvency(OperatingCompany company, Account account, Account owner,
            List<LoanContract> debts, EconomyLedger ledger, long now) throws JSONException {
        JSONObject receipt = company.getInsolvency();
        if (receipt == null || company.isClosedByInsolvency() || now < receipt.getLong("startsAt")) return;
        if (companies.get(company.getId()) != company || !company.getAccountId().equals(account.getId())
                || account.getType() != AccountType.COMPANY || owner.getType() != AccountType.PERSONAL)
            throw new IllegalArgumentException("Akun penyelesaian pailit tidak sesuai");
        if (account.getPositions().values().stream().anyMatch(position -> position.getQuantity() != 0)
                || account.getTotalCash(Currency.USD).isPositive() || account.getReservedCash(Currency.IDR).isPositive())
            return;
        List<InsolvencyClaim> claims = new ArrayList<>();
        Money debtTotal = Money.zero(Currency.IDR);
        for (LoanContract loan : debts) {
            if (loan.isClosed()) continue;
            if (loan.getCollateralId() != null) return;
            if (!account.getId().equals(loan.getAccountId()) || !"LOAN-CORP-01".equals(loan.getProductId()))
                throw new IllegalStateException("Klaim pinjaman usaha tidak sesuai");
            Money claim = loan.getTotalPayoffAmount();
            if (claim.isPositive()) {
                claims.add(new InsolvencyClaim(loan, claim));
                debtTotal = debtTotal.add(claim);
            }
        }

        Money cash = account.getAvailableCash(Currency.IDR);
        Money wages = company.getPayrollArrears();
        Money payrollPaid = minimum(cash, wages);
        Money creditorCash = minimum(cash.subtract(payrollPaid), debtTotal);
        List<InsolvencyShare> shares = new ArrayList<>();
        Money roundedTotal = Money.zero(Currency.IDR);
        for (InsolvencyClaim claim : claims) {
            BigDecimal[] division = creditorCash.getAmount().multiply(claim.due().getAmount())
                    .divideAndRemainder(debtTotal.getAmount());
            Money payment = new Money(division[0], Currency.IDR);
            roundedTotal = roundedTotal.add(payment);
            shares.add(new InsolvencyShare(claim, payment, division[1]));
        }
        shares.sort(Comparator.comparing(InsolvencyShare::remainder).reversed()
                .thenComparing(share -> share.claim().loan().getId()));
        int remainderUnits = creditorCash.subtract(roundedTotal).getAmount().intValueExact();
        Money surplus = cash.subtract(payrollPaid).subtract(creditorCash);
        String key = "INSOLVENCY-" + company.getId();
        if (payrollPaid.isPositive()) {
            ledger.recordMutation(key + "-PAYROLL", account, LedgerEntryType.COMPANY_PAYROLL, payrollPaid, false, now,
                    "Pembayaran gaji dari penyelesaian pailit");
            company.applyPayrollPayment(payrollPaid);
        }
        JSONArray payments = new JSONArray();
        for (int i = 0; i < shares.size(); i++) {
            InsolvencyShare share = shares.get(i);
            LoanContract loan = share.claim().loan();
            Money amount = i < remainderUnits ? share.payment().add(Money.of(1, Currency.IDR)) : share.payment();
            if (amount.isPositive()) ledger.recordMutation(key + "-LOAN-" + loan.getId(), account,
                    LedgerEntryType.LOAN_REPAYMENT, amount, false, now, "Pembayaran klaim pinjaman pailit " + loan.getId());
            loan.settleUnsecuredInsolvency(amount);
            payments.put(new JSONObject().put("loanId", loan.getId()).put("paid", amount.getAmount())
                    .put("unpaid", loan.getTotalPayoffAmount().getAmount()));
        }
        if (surplus.isPositive()) {
            ledger.recordMutation(key + "-OWNER-DEBIT", account, LedgerEntryType.COMPANY_CAPITAL_WITHDRAWAL,
                    surplus, false, now, "Pengembalian sisa kas pailit ke pemilik");
            ledger.recordMutation(key + "-OWNER-CREDIT", owner, LedgerEntryType.COMPANY_CAPITAL_WITHDRAWAL,
                    surplus, true, now, "Sisa kas penyelesaian pailit");
        }
        company.closeInsolvency(new JSONObject().put("closedAt", now).put("currency", "IDR")
                .put("cashBeforePayments", cash.getAmount()).put("payrollPaid", payrollPaid.getAmount())
                .put("payrollUnpaid", company.getPayrollArrears().getAmount())
                .put("loanPayments", payments).put("ownerSurplus", surplus.getAmount()));
    }

    private Money settlePayrollArrears(Account account, OperatingCompany company, EconomyLedger ledger, long timestamp) {
        Money payment = minimum(account.getAvailableCash(Currency.IDR), company.getPayrollArrears());
        if (payment.isPositive()) {
            ledger.recordMutation("PAYROLL-" + company.getId() + "-" + timestamp + "-" + ledger.getEntryCount(),
                    account, LedgerEntryType.COMPANY_PAYROLL, payment, false, timestamp,
                    "Pembayaran gaji dan tunggakan " + company.getName());
            company.applyPayrollPayment(payment);
        }
        return payment;
    }

    private OperatingCompany requireCompany(String companyId) {
        OperatingCompany company = companies.get(companyId);
        if (company == null) throw new IllegalArgumentException("Perusahaan tidak ditemukan");
        return company;
    }

    private List<Employee.Role> staffRoles(OperatingCompany company) {
        List<Employee.Role> roles = new ArrayList<>(Arrays.asList(Employee.Role.CEO,
                Employee.Role.OPERATIONS_MANAGER, Employee.Role.SALES_MANAGER, Employee.Role.HR_DIRECTOR));
        if (company.getSectorModel().equals("MANUFAKTUR")) roles.add(Employee.Role.PRODUCTION_MANAGER);
        return roles;
    }

    private Employee candidate(OperatingCompany company, Employee.Role role) {
        if (!staffRoles(company).contains(role)) throw new IllegalArgumentException("Jabatan tidak sesuai sektor perusahaan");
        // ponytail: a fixed candidate per role keeps recruitment deterministic without a second roster system.
        String base = "CAND-" + company.getId() + "-" + role.name();
        String employeeId = base;
        for (int suffix = 2; company.getEmployee(employeeId) != null; suffix++) employeeId = base + "-" + suffix;
        return new Employee(employeeId, "Kandidat " + role.getLabel(), role, 1);
    }

    private String department(Employee.Role role) {
        switch (role) {
            case CEO: return "Direksi";
            case HR_DIRECTOR: return "SDM";
            case SALES_MANAGER: return "Penjualan";
            case PRODUCTION_MANAGER: return "Produksi";
            default: return "Operasional";
        }
    }

    private OperatingCompany requireOperatingCompany(String companyId) {
        OperatingCompany company = requireCompany(companyId);
        if (!company.isOperating()) throw new IllegalStateException("Operasi usaha berhenti karena pengajuan pailit");
        return company;
    }

    public synchronized JSONObject getStaff(String companyId) throws JSONException {
        OperatingCompany company = requireCompany(companyId);
        JSONArray employees = new JSONArray();
        JSONArray candidates = new JSONArray();
        for (Employee employee : company.getEmployees()) employees.put(employee.toJsonObject()
                .put("roleLabel", employee.getRole().getLabel()).put("department", department(employee.getRole())));
        for (Employee.Role role : staffRoles(company)) {
            boolean occupied = company.getEmployees().stream().anyMatch(employee -> employee.getRole() == role);
            candidates.put(candidate(company, role).toJsonObject().put("roleLabel", role.getLabel())
                    .put("department", department(role)).put("available", !occupied));
        }
        return new JSONObject().put("success", true).put("companyId", companyId).put("employees", employees)
                .put("staffVersion", company.getStaffVersion())
                .put("candidates", candidates).put("dailyPayroll", company.calculateDailyPayroll().getAmount().toPlainString())
                .put("payrollArrears", company.getPayrollArrears().getAmount().toPlainString())
                .put("currency", "IDR").put("effectiveRule", "NEXT_DAILY_SETTLEMENT");
    }

    public synchronized JSONObject previewStaffAction(String companyId, String action, String employeeId, String role) throws JSONException {
        OperatingCompany company = requireOperatingCompany(companyId);
        if (action == null || employeeId == null || employeeId.trim().isEmpty())
            throw new IllegalArgumentException("Aksi dan identitas pegawai wajib diisi");
        if ((action.equals("HIRE") || action.equals("ASSIGN")) && (role == null || role.trim().isEmpty()))
            throw new IllegalArgumentException("Jabatan tujuan wajib diisi");
        Employee current = company.getEmployee(employeeId);
        Employee after;
        Money cost;
        switch (action) {
            case "HIRE":
                if (current != null) throw new IllegalStateException("Pegawai sudah direkrut");
                after = candidate(company, Employee.Role.valueOf(role));
                if (!employeeId.equals(after.getId())) throw new IllegalArgumentException("Kandidat tidak dikenal");
                cost = after.getDailySalary().multiply(2);
                break;
            case "TRAIN":
                if (current == null) throw new IllegalArgumentException("Pegawai tidak ditemukan");
                if (current.getLevel() >= 5) throw new IllegalStateException("Level pegawai sudah maksimum");
                after = new Employee(current.getId(), current.getName(), current.getRole(), current.getLevel());
                after.upgrade();
                cost = after.getDailySalary().multiply(3);
                break;
            case "ASSIGN":
                if (current == null) throw new IllegalArgumentException("Pegawai tidak ditemukan");
                if (current.getRole() == Employee.Role.CEO) throw new IllegalStateException("CEO tidak boleh meninggalkan jabatan");
                Employee.Role target = Employee.Role.valueOf(role);
                candidate(company, target);
                if (target == current.getRole()) throw new IllegalArgumentException("Jabatan tujuan harus berbeda");
                after = new Employee(current.getId(), current.getName(), target, current.getLevel());
                cost = after.getDailySalary().multiply(2);
                break;
            case "DISMISS":
                if (current == null) throw new IllegalArgumentException("Pegawai tidak ditemukan");
                if (current.getRole() == Employee.Role.CEO) throw new IllegalStateException("CEO tidak boleh diberhentikan tanpa pengganti");
                after = null;
                cost = current.getDailySalary();
                break;
            default: throw new IllegalArgumentException("Aksi pegawai tidak dikenal");
        }
        if (after != null && company.getEmployees().stream().anyMatch(employee ->
                !employee.getId().equals(employeeId) && employee.getRole() == after.getRole()))
            throw new IllegalStateException("Jabatan sudah terisi");
        Money basePayroll = Money.zero(Currency.IDR);
        for (Employee employee : company.getEmployees())
            if (!employee.getId().equals(employeeId)) basePayroll = basePayroll.add(employee.getDailySalary());
        if (after != null) basePayroll = basePayroll.add(after.getDailySalary());
        return new JSONObject().put("success", true).put("companyId", companyId).put("action", action)
                .put("staffVersion", company.getStaffVersion())
                .put("employeeId", employeeId).put("cost", cost.getAmount().toPlainString()).put("currency", "IDR")
                .put("salaryBefore", current == null ? "0" : current.getDailySalary().getAmount().toPlainString())
                .put("salaryAfter", after == null ? "0" : after.getDailySalary().getAmount().toPlainString())
                .put("dailyPayrollBefore", company.calculateDailyPayroll().getAmount().toPlainString())
                .put("dailyPayrollAfter", basePayroll.multiply(company.getBenefitTier().getCostMultiplier()).getAmount().toPlainString())
                .put("effectiveRule", "NEXT_DAILY_SETTLEMENT")
                .put("employeeAfter", after == null ? JSONObject.NULL : after.toJsonObject());
    }

    public synchronized JSONObject executeStaffAction(String requestId, String companyId, String action,
            String employeeId, String role, Account companyAccount, EconomyLedger ledger, long now) throws JSONException {
        return executeStaffAction(requestId, companyId, action, employeeId, role, companyAccount, ledger, now,
                requireCompany(companyId).getStaffVersion());
    }

    public synchronized JSONObject executeStaffAction(String requestId, String companyId, String action,
            String employeeId, String role, Account companyAccount, EconomyLedger ledger, long now, long expectedVersion) throws JSONException {
        OperatingCompany company = requireCompany(companyId);
        if (requestId == null || requestId.trim().isEmpty() || requestId.length() > 160)
            throw new IllegalArgumentException("ID aksi pegawai tidak valid");
        if (companyAccount == null || !company.getAccountId().equals(companyAccount.getId())
                || companyAccount.getType() != AccountType.COMPANY)
            throw new IllegalArgumentException("Akun bukan milik perusahaan");
        Objects.requireNonNull(ledger, "Ledger wajib tersedia");
        String payload = new JSONArray().put(action).put(employeeId).put(role == null ? "" : role).toString();
        JSONObject existing = company.getStaffReceipt(requestId);
        if (existing != null) {
            if (!payload.equals(existing.getString("payload"))) throw new IllegalArgumentException("ID aksi sudah digunakan untuk input berbeda");
            return new JSONObject(existing.toString());
        }
        if (expectedVersion != company.getStaffVersion()) throw new IllegalStateException("STALE: susunan atau kebijakan pegawai berubah; tinjau ulang biaya");
        if (company.getStaffVersion() == Long.MAX_VALUE) throw new IllegalStateException("Versi pegawai mencapai batas");
        JSONObject quote = previewStaffAction(companyId, action, employeeId, role);
        Money cost = new Money(new java.math.BigDecimal(quote.getString("cost")), Currency.IDR);
        if (companyAccount.getAvailableCash(Currency.IDR).subtract(cost).isLessThan(company.getPayrollArrears()))
            throw new IllegalStateException("Kas tidak cukup setelah menyisihkan tunggakan gaji");
        ledger.recordMutation("COMP-STAFF-" + new JSONArray().put(companyId).put(requestId), companyAccount,
                LedgerEntryType.TRANSACTION_FEE, cost, false, now, "Biaya " + action + " pegawai " + employeeId);
        if (quote.isNull("employeeAfter")) company.removeEmployee(employeeId);
        else company.addEmployee(Employee.fromJsonObject(quote.getJSONObject("employeeAfter")));
        JSONObject receipt = new JSONObject(quote.toString()).put("requestId", requestId).put("payload", payload)
                .put("status", "COMPLETED").put("receiptId", "STAFF-" + companyId + "-" + requestId);
        company.recordStaffReceipt(requestId, receipt);
        return receipt;
    }

    public synchronized JSONObject previewCapitalTransfer(String companyId, boolean toCompany, Account personal,
            Account companyAccount, Money amount) throws JSONException {
        OperatingCompany company = requireOperatingCompany(companyId);
        if (personal == null || personal.getType() != AccountType.PERSONAL || companyAccount == null
                || companyAccount.getType() != AccountType.COMPANY || !company.getAccountId().equals(companyAccount.getId())
                || amount == null || amount.getCurrency() != Currency.IDR || !amount.isPositive())
            throw new IllegalArgumentException("Akun atau nominal transfer tidak valid");
        Money available = (toCompany ? personal : companyAccount).getAvailableCash(Currency.IDR);
        Money reserve = company.getPayrollArrears().add(company.calculateDailyPayroll()).add(company.calculateDailyOperatingCost());
        boolean eligible = !available.isLessThan(amount) && (toCompany || !available.subtract(amount).isLessThan(reserve));
        String version = new JSONArray().put(company.getStaffVersion()).put(personal.getAvailableCash(Currency.IDR).getAmount().toPlainString())
                .put(companyAccount.getAvailableCash(Currency.IDR).getAmount().toPlainString()).put(company.getPayrollArrears().getAmount().toPlainString()).toString();
        return new JSONObject().put("success", true).put("companyId", companyId).put("toCompany", toCompany)
                .put("amount", amount.getAmount().toPlainString()).put("currency", "IDR").put("fee", "0")
                .put("version", version).put("eligible", eligible).put("personalAccountId", personal.getId())
                .put("companyAccountId", companyAccount.getId()).put("operatingReserve", reserve.getAmount().toPlainString())
                .put("reason", eligible ? "" : "Kas tersedia tidak cukup setelah cadangan operasional dan tunggakan");
    }

    public synchronized JSONObject executeCapitalTransfer(String requestId, String companyId, boolean toCompany,
            Account personal, Account companyAccount, Money amount, String expectedVersion, EconomyLedger ledger, long now) throws JSONException {
        OperatingCompany company = requireCompany(companyId);
        JSONObject quote = previewCapitalTransfer(companyId, toCompany, personal, companyAccount, amount);
        if (requestId == null || requestId.trim().isEmpty() || requestId.length() > 160 || now < 0)
            throw new IllegalArgumentException("Identitas transfer tidak valid");
        String payload = new JSONArray().put("CAPITAL").put(toCompany).put(personal.getId()).put(companyAccount.getId())
                .put(amount.getAmount().toPlainString()).toString();
        JSONObject previous = company.getStaffReceipt(requestId);
        if (previous != null) {
            if (!payload.equals(previous.getString("payload"))) throw new IllegalArgumentException("ID transfer sudah digunakan untuk input berbeda");
            return new JSONObject(previous.toString());
        }
        if (!quote.getString("version").equals(expectedVersion)) throw new IllegalStateException("STALE: saldo perusahaan berubah; tinjau ulang transfer");
        if (!quote.getBoolean("eligible")) throw new IllegalStateException(quote.getString("reason"));
        Account debit = toCompany ? personal : companyAccount, credit = toCompany ? companyAccount : personal;
        LedgerEntryType type = toCompany ? LedgerEntryType.COMPANY_CAPITAL_INJECTION : LedgerEntryType.COMPANY_CAPITAL_WITHDRAWAL;
        String key = "COMP-CAPITAL-" + new JSONArray().put(companyId).put(requestId);
        if (ledger.isRequestProcessed(key + "-DEBIT") || ledger.isRequestProcessed(key + "-CREDIT"))
            throw new IllegalStateException("Transfer terputus harus dipulihkan dari checkpoint transaksi");
        ledger.recordMutation(key + "-DEBIT", debit, type, amount, false, now, "Transfer modal " + companyId);
        ledger.recordMutation(key + "-CREDIT", credit, type, amount, true, now, "Penerimaan modal " + companyId);
        JSONObject receipt = new JSONObject(quote.toString()).put("requestId", requestId).put("payload", payload)
                .put("status", "COMPLETED").put("timestamp", now).put("receiptId", "CAPITAL-" + companyId + "-" + requestId);
        company.recordStaffReceipt(requestId, receipt);
        return receipt;
    }

    public synchronized JSONObject previewCompanyAction(String companyId, String action, int hours, String benefitTier) throws JSONException {
        OperatingCompany company = requireOperatingCompany(companyId);
        OperatingCompany projected = OperatingCompany.fromJsonObject(company.toJsonObject());
        Money cost = Money.zero(Currency.IDR);
        if ("UPGRADE".equals(action)) {
            projected.upgradeLevel();
            // ponytail: expansion is paid once and available at the next daily settlement, without a second construction clock.
            cost = company.calculateDailyOperatingCost().multiply(10).add(Money.of(5_000_000L * company.getLevel(), Currency.IDR));
        } else if ("POLICY".equals(action)) {
            projected.setWorkPolicy(hours, OperatingCompany.BenefitTier.valueOf(benefitTier));
        } else throw new IllegalArgumentException("Aksi perusahaan tidak dikenal");
        return new JSONObject().put("success", true).put("companyId", companyId).put("action", action)
                .put("version", company.getStaffVersion()).put("cost", cost.getAmount().toPlainString()).put("currency", "IDR")
                .put("levelBefore", company.getLevel()).put("levelAfter", projected.getLevel())
                .put("workHours", projected.getWorkHours()).put("benefitTier", projected.getBenefitTier().name())
                .put("dailyPayrollBefore", company.calculateDailyPayroll().getAmount().toPlainString())
                .put("dailyPayrollAfter", projected.calculateDailyPayroll().getAmount().toPlainString())
                .put("dailyCapacityBefore", company.calculateDailyCapacity().getAmount().toPlainString())
                .put("dailyCapacityAfter", projected.calculateDailyCapacity().getAmount().toPlainString())
                .put("dailyOperatingCostBefore", company.calculateDailyOperatingCost().getAmount().toPlainString())
                .put("dailyOperatingCostAfter", projected.calculateDailyOperatingCost().getAmount().toPlainString())
                .put("projectedDailyRevenueBefore", company.calculateDailyRevenue().getAmount().toPlainString())
                .put("projectedDailyRevenueAfter", projected.calculateDailyRevenue().getAmount().toPlainString())
                .put("projectedDailyCostBefore", company.calculateDailyPayroll().add(company.calculateDailyOperatingCost()).getAmount().toPlainString())
                .put("projectedDailyCostAfter", projected.calculateDailyPayroll().add(projected.calculateDailyOperatingCost()).getAmount().toPlainString())
                .put("projectedDailyProfitBefore", company.calculateDailyNetProfit().getAmount().toPlainString())
                .put("projectedDailyProfitAfter", projected.calculateDailyNetProfit().getAmount().toPlainString())
                .put("durationGameSeconds", 0).put("effectiveRule", "NEXT_DAILY_SETTLEMENT");
    }

    public synchronized JSONObject executeCompanyAction(String requestId, String companyId, String action,
            int hours, String benefitTier, long expectedVersion, Account companyAccount, EconomyLedger ledger, long timestamp) throws JSONException {
        OperatingCompany company = requireCompany(companyId);
        if (requestId == null || requestId.trim().isEmpty() || requestId.length() > 160 || timestamp < 0)
            throw new IllegalArgumentException("Identitas aksi perusahaan tidak valid");
        if (companyAccount == null || companyAccount.getType() != AccountType.COMPANY
                || !company.getAccountId().equals(companyAccount.getId()))
            throw new IllegalArgumentException("Akun bukan milik perusahaan");
        Objects.requireNonNull(ledger);
        String payload = new JSONArray().put(action).put(hours).put(benefitTier).toString();
        JSONObject existing = company.getStaffReceipt(requestId);
        if (existing != null) {
            if (!payload.equals(existing.getString("payload"))) throw new IllegalArgumentException("ID aksi sudah dipakai untuk input berbeda");
            return new JSONObject(existing.toString());
        }
        if (expectedVersion != company.getStaffVersion()) throw new IllegalStateException("STALE: perusahaan berubah; tinjau ulang");
        if (company.getStaffVersion() >= Long.MAX_VALUE - 1) throw new IllegalStateException("Versi perusahaan mencapai batas");
        JSONObject quote = previewCompanyAction(companyId, action, hours, benefitTier);
        Money cost = new Money(new java.math.BigDecimal(quote.getString("cost")), Currency.IDR);
        Money reserve = company.getPayrollArrears().add(company.calculateDailyPayroll()).add(company.calculateDailyOperatingCost());
        if (cost.isPositive() && companyAccount.getAvailableCash(Currency.IDR).subtract(cost).isLessThan(reserve))
            throw new IllegalStateException("Kas tidak cukup setelah menyisihkan tunggakan dan biaya operasi satu hari");
        if (cost.isPositive()) ledger.recordMutation("COMP-ACTION-" + new JSONArray().put(companyId).put(requestId),
                companyAccount, LedgerEntryType.TRANSACTION_FEE, cost, false, timestamp, "Biaya ekspansi " + company.getName());
        if ("UPGRADE".equals(action)) company.upgradeLevel();
        else {
            company.setWorkPolicy(hours, OperatingCompany.BenefitTier.valueOf(benefitTier));
            company.recordPolicy(timestamp);
        }
        JSONObject receipt = new JSONObject(quote.toString()).put("requestId", requestId).put("payload", payload)
                .put("status", "COMPLETED").put("timestamp", timestamp).put("receiptId", "COMPANY-" + companyId + "-" + requestId);
        company.recordStaffReceipt(requestId, receipt);
        return receipt;
    }

    public JSONArray exportState() throws JSONException {
        JSONArray arr = new JSONArray();
        for (OperatingCompany c : companies.values()) {
            arr.put(c.toJsonObject());
        }
        return arr;
    }

    public void restoreState(JSONArray arr) throws JSONException {
        Map<String, OperatingCompany> restored = new LinkedHashMap<>();
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                OperatingCompany c = OperatingCompany.fromJsonObject(arr.getJSONObject(i));
                if (restored.put(c.getId(), c) != null) throw new IllegalArgumentException("ID perusahaan duplikat");
            }
        }
        companies.clear();
        companies.putAll(restored);
    }
}
