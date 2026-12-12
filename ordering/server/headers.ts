const aliases: Record<string, string[]> = {
  sku: ["sku", "productid", "productcode", "cspc", "商品编号", "产品编号", "商品编码", "货号"],
  name: ["name", "productname", "description", "商品名称", "产品名称", "品名"],
  category: ["category", "department", "类别", "商品类别", "品类", "部门"],
  brand: ["brand", "manufacturer", "品牌", "制造商"],
  packageSize: ["packagesize", "bottlesize", "size", "规格", "容量", "包装规格"],
  receiptRef: ["receiptref", "purchaseorderline", "purchaseorder", "ponumber", "orderline", "po line", "采购订单号", "采购单号", "订单行", "入库单号"],
  expectedReceiptDate: ["expectedreceiptdate", "expectedarrivaldate", "expecteddate", "promiseddate", "duedate", "预计收货日期", "预计到货日期", "预计日期", "承诺交货日期"],
  receiptUnits: ["receiptunits", "orderedunits", "openorderunits", "quantityordered", "unitsordered", "sellableunits", "采购单位数", "订货单位数", "在途单位数", "未交单位数"],
  store: ["store", "store name", "location", "门店", "店铺", "位置"],
  onHand: ["onhand", "qtyonhand", "inventory", "stockonhand", "库存", "库存箱", "现有库存", "现货库存数量", "库存数量"],
  inTransit: ["intransit", "onorder", "qtyonorder", "onorderqty", "orderedqty", "在途", "在途库存", "在途库存箱", "在途数量", "在途数量箱", "已订货", "已订货数量"],
  sales14: ["sales14", "2weeksales", "twoweeksales", "两周销量", "两周销量箱", "近两周销量", "14天销量", "2周销量"],
  sales90: ["sales90", "3monthsales", "threemonthsales", "sales3month", "近三个月销量", "近三个月销量箱", "三个月销量", "三个月销量箱", "90天销量", "90天销量箱", "3月销量"],
  casePack: ["casepack", "unitspercase", "eachespercase", "packsize", "每箱数量", "每箱数量箱", "箱规", "每箱件数", "装箱数"],
  moq: ["moq", "minimumcases", "minimumorderqty", "最低箱数", "最小箱数", "起订箱数"],
  increment: ["increment", "caseincrement", "orderincrement", "箱数增量", "箱规增量"],
  asOf: ["asof", "reportdate", "date", "salesdate", "transactiondate", "businessdate", "报表日期", "日期", "销售日期", "交易日期", "业务日期"],
  snapshotDate: ["snapshotdate", "snapshotasof", "catalogdate", "assortmentdate", "目录快照日期", "商品快照日期", "目录日期"],
  price: ["price", "currentprice", "regularprice", "价格", "当前价格", "零售价", "常规价格"],
  promo: ["promo", "promoprice", "ltoprice", "futureprice", "促销价", "促销价格"],
  start: ["start", "promostart", "effectivedate", "开始日期", "生效日期", "促销开始"],
  end: ["end", "promoend", "expirydate", "结束日期", "到期日期", "促销结束"],
  unitsSold: ["unitssold", "quantitysold", "salesqty", "qtysold", "units", "quantity", "售出数量", "售出数量箱", "销售数量", "销售数量箱", "销量", "销售件数"],
  stockout: ["stockout", "outofstock", "stockoutflag", "缺货", "缺货标记", "断货"],
  promotion: ["promotion", "onpromotion", "promoflag", "促销", "促销标记", "促销中"],
  calendarAvailableFrom: ["calendaravailablefrom", "snapshotavailablefrom", "knownfrom", "日历可用日期", "快照可用日期"],
  coverageComplete: ["coveragecomplete", "completecoverage", "完整覆盖", "覆盖完整", "已核实完整覆盖"],
  coveredStart: ["coveredstart", "coveragefrom", "coveredfrom", "覆盖开始日期", "覆盖起始日期"],
  coveredEnd: ["coveredend", "coverageto", "coveredthrough", "覆盖结束日期", "覆盖截止日期"],
  eventDate: ["eventdate", "holidaydate", "活动日期", "节假日日期", "事件日期"],
  eventType: ["eventtype", "eventname", "holidayname", "活动类型", "节假日名称", "事件类型"],
};

const normalize = (value: unknown) =>
  String(value ?? "")
    .trim()
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

export function keyFor(value: unknown) {
  const normalized = normalize(value);
  return Object.keys(aliases).find((key) =>
    aliases[key].some((alias) => normalize(alias) === normalized),
  );
}
