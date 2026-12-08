function formatMoney(value) {
  return Number(value || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function formatLabel(value) {
  return value.replaceAll('_', ' ').replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function formatAnalysisValue(value) {
  if (Array.isArray(value)) return value.length ? value.join(', ') : 'None identified';
  if (value && typeof value === 'object') return JSON.stringify(value);
  return value === null || value === undefined || value === '' ? '—' : String(value);
}

export default function QuotePreviewModal({ quote, analysis, onClose }) {
  if (!quote) return null;

  const currency = quote.currency || 'KES';
  const total = formatMoney(quote.totals.grand_total);
  const shortMessage = [
    `Hello ${quote.client_name}, your D2-Transport repair estimate ${quote.job_number} is ready.`,
    `Estimated total: ${currency} ${total}.`,
    `Please review the attached estimate and reply APPROVE ${quote.job_number} or contact us with questions.`
  ].join(' ');
  const whatsappUrl = quote.phone_whatsapp
    ? `https://wa.me/${quote.phone_whatsapp.replace(/\D/g, '')}?text=${encodeURIComponent(shortMessage)}`
    : null;
  const findings = quote.pins || [];
  const extraction = analysis?.extraction && typeof analysis.extraction === 'object'
    ? analysis.extraction
    : null;

  return (
    <section className="space-y-3 rounded-xl border border-emerald-700/60 bg-slate-900 p-4 text-slate-100">
      <style>{`
        @media print {
          body * { visibility: hidden !important; }
          #garage-quote-document, #garage-quote-document * { visibility: visible !important; }
          #garage-quote-document {
            position: absolute !important;
            inset: 0 !important;
            width: 100% !important;
            max-width: none !important;
            margin: 0 !important;
            border: 0 !important;
            color: #111827 !important;
            background: #fff !important;
            box-shadow: none !important;
          }
          .quote-no-print { display: none !important; }
        }
      `}</style>

      <div className="quote-no-print flex items-center justify-between gap-3">
        <h2 className="text-sm font-semibold text-emerald-400">
          Repair Estimate · {quote.job_number}
        </h2>
        <button type="button" onClick={onClose} className="text-xs text-slate-400 hover:text-white">
          Close
        </button>
      </div>

      <article id="garage-quote-document" className="garage-quote-card space-y-5 rounded-lg bg-white p-6 text-slate-900">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-emerald-800 pb-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-widest text-emerald-800">D2-Transport · Commercial Garage</p>
            <h1 className="mt-1 text-2xl font-bold">Repair Estimate</h1>
            <p className="text-sm text-slate-600">Inspection findings and estimated repair costs</p>
          </div>
          <div className="text-right text-sm">
            <div><strong>Job:</strong> {quote.job_number}</div>
            <div><strong>Date:</strong> {new Date().toLocaleDateString()}</div>
            <div><strong>Customer:</strong> {quote.client_name || '—'}</div>
            <div><strong>Vehicle:</strong> {quote.rig || '—'}</div>
          </div>
        </header>

        <section>
          <h3 className="mb-2 text-sm font-bold uppercase tracking-wide text-slate-700">Inspection findings</h3>
          {findings.length ? (
            <ul className="grid gap-2 sm:grid-cols-2">
              {findings.map((pin) => (
                <li key={pin.id} className="rounded border border-slate-200 p-3 text-sm">
                  <div className="font-semibold">{pin.vehicle_role} · {pin.mesh_zone}</div>
                  <div className="text-xs font-bold text-amber-800">{pin.severity} · {pin.stage}</div>
                  <p className="mt-1 text-slate-700">{pin.notes || 'Inspection point recorded.'}</p>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-slate-600">No inspection findings recorded.</p>}
        </section>

        {extraction && (
          <section>
            <h3 className="mb-2 text-sm font-bold uppercase tracking-wide text-slate-700">Diagnostic image analysis</h3>
            <dl className="grid gap-2 sm:grid-cols-2">
              {Object.entries(extraction).map(([key, value]) => (
                <div key={key} className="rounded border border-slate-200 p-2 text-sm">
                  <dt className="text-xs font-semibold uppercase text-slate-500">{formatLabel(key)}</dt>
                  <dd className="mt-1 break-words text-slate-800">{formatAnalysisValue(value)}</dd>
                </div>
              ))}
            </dl>
            <p className="mt-2 text-xs text-slate-500">Image analysis is advisory and must be confirmed by a qualified mechanic.</p>
          </section>
        )}

        <section>
          <h3 className="mb-2 text-sm font-bold uppercase tracking-wide text-slate-700">Parts estimate</h3>
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-slate-300 text-xs uppercase text-slate-500">
                <th className="py-2">Part</th><th className="py-2">Qty</th><th className="py-2">Unit</th><th className="py-2 text-right">Amount</th>
              </tr>
            </thead>
            <tbody>
              {(quote.parts || []).map((part) => (
                <tr key={part.item_id} className="border-b border-slate-100">
                  <td className="py-2">{part.part_name}<div className="text-xs text-slate-500">{part.sku}{part.oem_number ? ` · OEM ${part.oem_number}` : ''}</div></td>
                  <td className="py-2">{part.qty}</td>
                  <td className="py-2">{currency} {formatMoney(part.unit_price)}</td>
                  <td className="py-2 text-right">{currency} {formatMoney(part.line_total)}</td>
                </tr>
              ))}
              {!(quote.parts || []).length && <tr><td colSpan="4" className="py-3 text-slate-500">Parts allocation pending confirmation.</td></tr>}
            </tbody>
            <tfoot>
              <tr><td colSpan="3" className="py-2 text-right font-semibold">Parts subtotal</td><td className="py-2 text-right font-semibold">{currency} {formatMoney(quote.totals.parts_total)}</td></tr>
            </tfoot>
          </table>
        </section>

        <section>
          <h3 className="mb-2 text-sm font-bold uppercase tracking-wide text-slate-700">Labour estimate</h3>
          <table className="w-full border-collapse text-left text-sm">
            <tbody>
              {(quote.labor || []).map((item, index) => (
                <tr key={`${item.description}-${index}`} className="border-b border-slate-100">
                  <td className="py-2">{item.description}</td>
                  <td className="py-2 text-right">{currency} {formatMoney(item.amount)}</td>
                </tr>
              ))}
              {!(quote.labor || []).length && <tr><td className="py-3 text-slate-500">Labour to be confirmed.</td></tr>}
            </tbody>
            <tfoot>
              <tr><td className="py-2 text-right font-semibold">Labour subtotal</td><td className="py-2 text-right font-semibold">{currency} {formatMoney(quote.totals.labor_total)}</td></tr>
            </tfoot>
          </table>
        </section>

        <section className="rounded-lg bg-emerald-950 p-4 text-white">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <div className="text-xs uppercase tracking-wide text-emerald-200">Estimated total</div>
              <div className="text-2xl font-bold">{currency} {total}</div>
            </div>
            {Number(quote.totals.deposit_required) > 0 && (
              <div className="text-right text-sm">
                <div>Deposit required: {currency} {formatMoney(quote.totals.deposit_required)}</div>
                <div>Deposit received: {currency} {formatMoney(quote.totals.deposit_paid)}</div>
              </div>
            )}
          </div>
        </section>

        <footer className="border-t border-slate-200 pt-3 text-xs text-slate-500">
          Estimate only; final charges may change if additional faults are found. Please approve this estimate before repair work proceeds.
        </footer>
      </article>

      <div className="quote-no-print flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => window.print()}
          className="rounded bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
        >
          Print / Save as PDF
        </button>
        {whatsappUrl ? (
          <a
            href={whatsappUrl}
            target="_blank"
            rel="noreferrer"
            className="rounded bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
          >
            Open short message in WhatsApp
          </a>
        ) : <span className="text-xs text-amber-300">Customer WhatsApp number is not on file.</span>}
        <span className="text-xs text-slate-400">Save the estimate as a PDF, then attach it to the WhatsApp message.</span>
      </div>
    </section>
  );
}
