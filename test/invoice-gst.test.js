var assert = require('node:assert/strict');
var test = require('node:test');
var store = require('../lib/store');
var app = require('../server');
var orderRoutes = require('../routes/orders');
var reportRoutes = require('../routes/reports');
var pricing = require('../lib/pricing');
var invoice = require('../lib/invoice');
var reports = require('../lib/reports');

function callRoute(router, method, path, req) {
  var layer = router.stack.find(function (entry) {
    return entry.route && entry.route.path === path && entry.route.methods[method];
  });
  assert.ok(layer, 'Expected a registered route for ' + method + ' ' + path);

  var response = { statusCode: 200, body: undefined };
  req.method = method.toUpperCase();
  layer.route.dispatch(req, {
    status: function (code) {
      response.statusCode = code;
      return this;
    },
    json: function (body) {
      response.body = JSON.parse(JSON.stringify(body));
    },
    send: function (body) {
      response.body = body;
    }
  }, function (error) {
    throw error || new Error('Route did not respond');
  });
  return response;
}

test('mixed HSN Khata checkout, printable invoice and reconciliation agree', function (t) {
  var db = {
    nextOrderId: 1001,
    products: [
      { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 500, stock: 10 },
      { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 1000, stock: 10 }
    ],
    customers: [{ id: 1, name: 'Retail Customer', creditLimit: 5000 }],
    orders: []
  };
  t.mock.method(store, 'read', function () { return db; });
  var write = t.mock.method(store, 'write', function (saved) {
    assert.strictEqual(saved, db);
  });

  var checkout = {
    items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }],
    coupon: ' save10 ',
    paymentMode: 'khata',
    customerId: 1
  };
  var previewResponse = callRoute(reportRoutes, 'post', '/pricing/preview', { body: checkout });
  assert.equal(previewResponse.statusCode, 200);
  var preview = previewResponse.body;
  assert.equal(preview.couponStatus.code, 'SAVE10');
  assert.deepEqual(preview.totals, {
    subtotal: 2000, discount: 150, taxable: 1850, tax: 157.25,
    cgst: 78.63, sgst: 78.62, total: 2007.25,
    lines: [
      { id: 1, name: 'Rice', hsn: '1006', gstPercent: 5, gross: 1000,
        discount: 75, taxable: 925, tax: 46.25, net: 971.25 },
      { id: 2, name: 'Ghee', hsn: '0405', gstPercent: 12, gross: 1000,
        discount: 75, taxable: 925, tax: 111, net: 1036 }
    ]
  });

  var orderResponse = callRoute(orderRoutes, 'post', '/orders', { body: checkout });
  assert.equal(orderResponse.statusCode, 201);
  var order = orderResponse.body;
  assert.deepEqual(db.orders, [order]);
  assert.equal(write.mock.callCount(), 1);
  assert.deepEqual([order.coupon, order.subtotal, order.discount, order.tax, order.total],
    ['SAVE10', 2000, 150, 157.25, 2007.25]);
  assert.deepEqual(order.items, [
    { id: 1, name: 'Rice', sku: 'RICE', hsn: '1006', price: 500, qty: 2 },
    { id: 2, name: 'Ghee', sku: 'GHEE', hsn: '0405', price: 1000, qty: 1 }
  ]);
  assert.deepEqual(db.products.map(function (product) { return product.stock; }), [8, 9]);
  assert.equal(db.customers[0].totalBilled, 2007.25);
  assert.equal(db.customers[0].balance, 2007.25);

  var figures = invoice.computeInvoiceFigures(order);
  assert.deepEqual(figures, {
    subtotal: 2000, discount: 150, tax: 157.25, cgst: 78.63, sgst: 78.62, total: 2007.25,
    rows: [
      { name: 'Rice', sku: 'RICE', hsn: '1006', qty: 2, price: 500,
        gstPercent: 5, line: 1000, lineTax: 46.25 },
      { name: 'Ghee', sku: 'GHEE', hsn: '0405', qty: 1, price: 1000,
        gstPercent: 12, line: 1000, lineTax: 111 }
    ]
  });
  var invoiceResponse = callRoute(app._router, 'get', '/orders/:id/invoice', {
    params: { id: '1001' }
  });
  assert.equal(invoiceResponse.statusCode, 200);
  var html = invoiceResponse.body;
  assert.match(html, /5%<\/td><td class="r">₹46\.25/);
  assert.match(html, /12%<\/td><td class="r">₹111\.00/);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹157\.25/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2007\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  var reportResponse = callRoute(reportRoutes, 'get', '/reports/gst-reconciliation', {});
  assert.equal(reportResponse.statusCode, 200);
  assert.deepEqual(reportResponse.body, {
    totalChecked: 1, mismatchCount: 0, totalDelta: 0,
    rows: [{
      orderId: 1001, date: order.date, customer: 'Retail Customer', coupon: 'SAVE10',
      ledgerSubtotal: 2000, ledgerDiscount: 150, ledgerTax: 157.25, ledgerTotal: 2007.25,
      invoiceDiscount: 150, invoiceTax: 157.25, invoiceTotal: 2007.25, delta: 0, matched: true
    }]
  });
});

test('an undiscounted order at the default GST rate reconciles without a notice', function () {
  var order = {
    id: 1,
    items: [{ name: 'Tea', price: 100, qty: 1 }],
    subtotal: 100, discount: 0, tax: 18, total: 118
  };
  var billed = pricing.computeTotals(order.items);
  assert.deepEqual([billed.tax, billed.cgst, billed.sgst, billed.total], [18, 9, 9, 118]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
  var report = reports.getGstReconciliation({ orders: [order] });
  assert.equal(report.mismatchCount, 0);
  assert.equal(report.totalDelta, 0);
  assert.equal(report.rows[0].matched, true);
  assert.equal(report.rows[0].invoiceTotal, 118);
});

test('invoice and pricing agree on decimal, zero and percent GST overrides', function () {
  var items = [
    { name: 'Decimal override', price: 100, qty: 1, gstRate: 0.05 },
    { name: 'Zero override', price: 100, qty: 1, gstRate: 0, hsn: '0405' },
    { name: 'Percent override', price: 100, qty: 1, gstRate: 12, hsn: '1006' }
  ];
  var billed = pricing.computeTotals(items);
  var printed = invoice.computeInvoiceFigures({ items: items });
  assert.deepEqual(billed.lines.map(function (line) { return [line.gstPercent, line.tax]; }),
    [[5, 5], [0, 0], [12, 12]]);
  assert.deepEqual(printed.rows.map(function (row) { return [row.gstPercent, row.lineTax]; }),
    [[5, 5], [0, 0], [12, 12]]);
  assert.deepEqual([billed.tax, billed.total], [17, 317]);
  assert.deepEqual([printed.tax, printed.total], [17, 317]);
});

test('invoice and checkout both sum rounded line GST', function () {
  var items = [{ price: 0.03, qty: 1 }, { price: 0.03, qty: 1 }];
  var billed = pricing.computeTotals(items);
  var printed = invoice.computeInvoiceFigures({ items: items });
  assert.deepEqual(billed.lines.map(function (line) { return line.tax; }), [0.01, 0.01]);
  assert.deepEqual(printed.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.deepEqual([billed.tax, billed.total], [0.02, 0.08]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.02, 0.01, 0.01, 0.08]);
});

test('CURRENT BEHAVIOUR: a tax-only mismatch counts in reconciliation but has zero total delta and no invoice notice', function () {
  var order = {
    id: 1,
    items: [{ name: 'Legacy item', price: 100, qty: 1 }],
    subtotal: 100, discount: 0, tax: 5, total: 118
  };
  var cancelled = { id: 2, status: 'cancelled', items: order.items, total: 105 };
  var report = reports.getGstReconciliation({ orders: [order, cancelled] });
  assert.equal(report.totalChecked, 1);
  assert.equal(report.mismatchCount, 1);
  assert.equal(report.totalDelta, 0);
  assert.deepEqual(report.rows.map(function (row) {
    return [row.orderId, row.ledgerTax, row.invoiceTax, row.delta, row.matched];
  }), [[1, 5, 18, 0, false]]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice figures match the stored bill for mixed HSN rates and a capped coupon', function () {
  var order = {
    items: [
      { name: 'Rice', hsn: '1006', price: 500, qty: 2 },
      { name: 'Ghee', hsn: '0405', price: 1000, qty: 1 }
    ],
    coupon: 'SAVE10',
    subtotal: 2000,
    discount: 150,
    tax: 157.25,
    total: 2007.25
  };
  var printed = invoice.computeInvoiceFigures(order);
  assert.equal(printed.total, order.total);
  assert.equal(printed.subtotal, order.subtotal);
  assert.equal(printed.discount, order.discount);
  assert.equal(printed.tax, order.tax);
  assert.deepEqual([printed.cgst, printed.sgst], [78.63, 78.62]);
  assert.deepEqual(printed.rows.map(function (row) { return [row.gstPercent, row.lineTax]; }),
    [[5, 46.25], [12, 111]]);
});
