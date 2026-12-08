import { useCallback, useEffect, useState } from 'react';
import api from '../api';

const cardStyle = {
    background: '#fff',
    border: '1px solid #d6d3c9',
    borderRadius: 10,
    padding: 18,
    overflowX: 'auto'
};

const formatKes = (value) => `KES ${Number(value || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
})}`;

function getActualItemForm(voucher) {
    if (voucher.actual_purchase_items?.length) {
        return voucher.actual_purchase_items.map((item) => ({
            requested_item_id: item.requested_item_id === null ? '' : String(item.requested_item_id),
            item_name: item.item_name || '',
            actual_quantity: String(item.actual_quantity || ''),
            actual_unit_price: String(item.actual_unit_price ?? ''),
            supplier_name: item.supplier_name || ''
        }));
    }
    return (voucher.requested_purchase_items || []).map((item) => ({
        requested_item_id: String(item.id),
        item_name: item.item_name,
        actual_quantity: String(item.requested_quantity),
        actual_unit_price: '',
        supplier_name: ''
    }));
}

export default function AccountReceivablePayable() {
    const [vouchers, setVouchers] = useState([]);
    const [filter, setFilter] = useState('ALL');
    const [page, setPage] = useState(1);
    const [total, setTotal] = useState(0);
    const [notes, setNotes] = useState({});
    const [supplierNames, setSupplierNames] = useState({});
    const [expenseTypes, setExpenseTypes] = useState({});
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [loading, setLoading] = useState(true);
    const [busyVoucherId, setBusyVoucherId] = useState(null);
    const [actualItemForms, setActualItemForms] = useState({});
    const [refresh, setRefresh] = useState(0);

    useEffect(() => {
        let active = true;
        api.get('/ap-audit/reconciled-petty-cash', { params: { audit_status: filter, page } })
            .then((response) => {
                if (!active) return;
                setVouchers(Array.isArray(response.data.vouchers) ? response.data.vouchers : []);
                setActualItemForms(Object.fromEntries(
                    (response.data.vouchers || []).map((voucher) => [voucher.id, getActualItemForm(voucher)])
                ));
                setTotal(Number(response.data.total) || 0);
            })
            .catch((requestError) => {
                if (active) setError(requestError.response?.data?.error || 'Failed to load reconciled petty cash audit list.');
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => { active = false; };
    }, [filter, page, refresh]);

    const updateActualItem = (voucherId, itemIndex, key, value) => {
        setActualItemForms((current) => ({
            ...current,
            [voucherId]: (current[voucherId] || []).map((item, index) =>
                index === itemIndex ? { ...item, [key]: value } : item
            )
        }));
    };

    const handleSaveActualItems = useCallback(async (voucher) => {
        const items = actualItemForms[voucher.id] || [];
        if (items.some((item) =>
            !item.item_name.trim() ||
            !item.supplier_name.trim() ||
            !Number.isFinite(Number(item.actual_quantity)) ||
            Number(item.actual_quantity) <= 0 ||
            item.actual_unit_price === '' ||
            !Number.isFinite(Number(item.actual_unit_price)) ||
            Number(item.actual_unit_price) < 0
        )) {
            setError('Each actual purchase line needs an item, positive quantity, price, and supplier.');
            return;
        }

        setBusyVoucherId(voucher.id);
        setError('');
        setMessage('');
        try {
            const response = await api.put(`/ap-audit/reconciled-petty-cash/${voucher.id}/actual-items`, {
                items: items.map((item) => ({
                    requested_item_id: item.requested_item_id ? Number(item.requested_item_id) : null,
                    item_name: item.item_name.trim(),
                    actual_quantity: Number(item.actual_quantity),
                    actual_unit_price: Number(item.actual_unit_price),
                    supplier_name: item.supplier_name.trim()
                }))
            });
            setMessage(response.data.message);
            setLoading(true);
            setRefresh((current) => current + 1);
        } catch (requestError) {
            setError(requestError.response?.data?.error || 'Failed to save actual purchase items.');
        } finally {
            setBusyVoucherId(null);
        }
    }, [actualItemForms]);

    const handlePcAuditDecision = useCallback(async (voucher, decision) => {
        const auditNotes = (notes[voucher.id] || '').trim();
        if (decision === 'Discrepancy Flagged' && !auditNotes) {
            setError('Enter a reason before flagging a discrepancy.');
            return;
        }

        setBusyVoucherId(voucher.id);
        setError('');
        setMessage('');
        try {
            const response = await api.patch(`/ap-audit/reconciled-petty-cash/${voucher.id}/review`, {
                ap_audit_status: decision,
                ap_audit_notes: auditNotes
            });
            setMessage(response.data.message);
            setLoading(true);
            setRefresh((current) => current + 1);
        } catch (requestError) {
            setError(requestError.response?.data?.error || 'Failed to save AP audit review.');
        } finally {
            setBusyVoucherId(null);
        }
    }, [notes]);

    const handleLinkApBill = useCallback(async (voucher) => {
        const supplierName = (supplierNames[voucher.id] || '').trim();
        if (!supplierName) {
            setError(`Enter the supplier for voucher ${voucher.voucher_no} before linking it to Accounts Payable.`);
            return;
        }

        setBusyVoucherId(voucher.id);
        setError('');
        setMessage('');
        try {
            const response = await api.post(`/ap-audit/reconciled-petty-cash/${voucher.id}/link-ap-bill`, {
                supplier_name: supplierName,
                expense_type: expenseTypes[voucher.id] || 'Spares & Consumables'
            });
            setMessage(response.data.message);
            setLoading(true);
            setRefresh((current) => current + 1);
        } catch (requestError) {
            setError(requestError.response?.data?.error || 'Failed to link voucher to Accounts Payable.');
        } finally {
            setBusyVoucherId(null);
        }
    }, [expenseTypes, supplierNames]);

    return (
        <main style={{ background: '#faf9f5', minHeight: '100vh', padding: 24, color: '#14281d' }}>
            <section style={{ ...cardStyle, maxWidth: 1360, margin: '0 auto' }}>
                <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
                    <div>
                        <h1 style={{ margin: '0 0 6px' }}>Accounts Payable · Petty Cash Audit</h1>
                        <p style={{ margin: 0 }}>Review reconciled vouchers and prevent duplicate AP booking.</p>
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
                        <label>
                            Audit status{' '}
                            <select
                                aria-label="Filter by audit status"
                                value={filter}
                                onChange={(event) => {
                                    setLoading(true);
                                    setError('');
                                    setVouchers([]);
                                    setPage(1);
                                    setFilter(event.target.value);
                                }}
                            >
                                <option value="ALL">All statuses</option>
                                <option value="Pending AP Audit">Pending AP Audit</option>
                                <option value="Audit Passed">Audit Passed</option>
                                <option value="Discrepancy Flagged">Discrepancy Flagged</option>
                            </select>
                        </label>
                        <button
                            type="button"
                            disabled={loading}
                            onClick={() => {
                                setLoading(true);
                                setError('');
                                setRefresh((current) => current + 1);
                            }}
                        >
                            Refresh
                        </button>
                    </div>
                </header>

                {error && <p role="alert" style={{ color: '#991b1b' }}>{error}</p>}
                {message && <p role="status" style={{ color: '#166534' }}>{message}</p>}

                {loading ? <p role="status">Loading petty cash audit records…</p> : (
                    <table style={{ width: '100%', minWidth: 980, marginTop: 16, borderCollapse: 'collapse', textAlign: 'left' }}>
                        <thead>
                            <tr>
                                <th>Voucher</th>
                                <th>Requester / purpose</th>
                                <th>Spent / variance</th>
                                <th>eTIMS invoice</th>
                                <th>Audit</th>
                                <th>Review / AP link</th>
                            </tr>
                        </thead>
                        <tbody>
                            {vouchers.map((voucher) => {
                                const isBusy = busyVoucherId !== null;
                                const isLinked = Boolean(voucher.posted_to_ap_bill_id);
                                return (
                                    <tr key={voucher.id} style={{ borderTop: '1px solid #e5e7eb', verticalAlign: 'top' }}>
                                        <td style={{ padding: '12px 8px' }}>
                                            <strong>{voucher.voucher_no}</strong>
                                            <div>{voucher.created_at ? new Date(voucher.created_at).toLocaleDateString() : '—'}</div>
                                        </td>
                                        <td style={{ padding: '12px 8px' }}>
                                            <strong>{voucher.requester_name || 'Unknown requester'}</strong>
                                            <div>{voucher.purpose}</div>
                                            <div style={{ color: '#52665a' }}>{voucher.items_requested} → {voucher.items_bought || '—'}</div>
                                            {voucher.requested_purchase_items?.length > 0 && (
                                                <section style={{ marginTop: 12, padding: 10, border: '1px solid #d6d3c9', borderRadius: 6, minWidth: 350 }}>
                                                    <strong>Planned vs actual purchase lines</strong>
                                                    <div style={{ fontSize: 12, margin: '6px 0' }}>
                                                        Planned: {voucher.requested_purchase_items.map((item) =>
                                                            `${item.item_name} × ${item.requested_quantity}`
                                                        ).join('; ')}
                                                    </div>
                                                    <div style={{ display: 'grid', gap: 8 }}>
                                                        {(actualItemForms[voucher.id] || []).map((item, index) => (
                                                            <div key={index} style={{ display: 'grid', gridTemplateColumns: 'minmax(120px, 1fr) minmax(100px, 1fr)', gap: 5 }}>
                                                                <select
                                                                    aria-label={`Planned item for actual line ${index + 1}, voucher ${voucher.voucher_no}`}
                                                                    value={item.requested_item_id}
                                                                    onChange={(event) => {
                                                                        const selected = voucher.requested_purchase_items.find((line) => String(line.id) === event.target.value);
                                                                        updateActualItem(voucher.id, index, 'requested_item_id', event.target.value);
                                                                        if (selected) updateActualItem(voucher.id, index, 'item_name', selected.item_name);
                                                                    }}
                                                                >
                                                                    <option value="">Unplanned item</option>
                                                                    {voucher.requested_purchase_items.map((planned) => (
                                                                        <option key={planned.id} value={planned.id}>{planned.item_name}</option>
                                                                    ))}
                                                                </select>
                                                                <input
                                                                    aria-label={`Actual item name ${index + 1}, voucher ${voucher.voucher_no}`}
                                                                    maxLength={140}
                                                                    placeholder="Actual item"
                                                                    value={item.item_name}
                                                                    onChange={(event) => updateActualItem(voucher.id, index, 'item_name', event.target.value)}
                                                                />
                                                                <input
                                                                    aria-label={`Actual quantity ${index + 1}, voucher ${voucher.voucher_no}`}
                                                                    type="number"
                                                                    min="0.01"
                                                                    step="0.01"
                                                                    placeholder="Quantity bought"
                                                                    value={item.actual_quantity}
                                                                    onChange={(event) => updateActualItem(voucher.id, index, 'actual_quantity', event.target.value)}
                                                                />
                                                                <input
                                                                    aria-label={`Actual unit price ${index + 1}, voucher ${voucher.voucher_no}`}
                                                                    type="number"
                                                                    min="0"
                                                                    step="0.01"
                                                                    placeholder="Unit price"
                                                                    value={item.actual_unit_price}
                                                                    onChange={(event) => updateActualItem(voucher.id, index, 'actual_unit_price', event.target.value)}
                                                                />
                                                                <input
                                                                    aria-label={`Supplier ${index + 1}, voucher ${voucher.voucher_no}`}
                                                                    maxLength={140}
                                                                    placeholder="Supplier"
                                                                    value={item.supplier_name}
                                                                    onChange={(event) => updateActualItem(voucher.id, index, 'supplier_name', event.target.value)}
                                                                />
                                                                <button
                                                                    type="button"
                                                                    disabled={(actualItemForms[voucher.id] || []).length === 1}
                                                                    onClick={() => setActualItemForms((current) => ({
                                                                        ...current,
                                                                        [voucher.id]: (current[voucher.id] || []).filter((_, lineIndex) => lineIndex !== index)
                                                                    }))}
                                                                >
                                                                    Remove line
                                                                </button>
                                                            </div>
                                                        ))}
                                                        <div style={{ display: 'flex', gap: 8 }}>
                                                            <button
                                                                type="button"
                                                                disabled={(actualItemForms[voucher.id] || []).length >= 100}
                                                                onClick={() => {
                                                                    const firstPlanned = voucher.requested_purchase_items[0];
                                                                    setActualItemForms((current) => ({
                                                                        ...current,
                                                                        [voucher.id]: [...(current[voucher.id] || []), {
                                                                            requested_item_id: firstPlanned ? String(firstPlanned.id) : '',
                                                                            item_name: firstPlanned?.item_name || '',
                                                                            actual_quantity: firstPlanned ? String(firstPlanned.requested_quantity) : '',
                                                                            actual_unit_price: '',
                                                                            supplier_name: ''
                                                                        }]
                                                                    }));
                                                                }}
                                                            >
                                                                Add actual line
                                                            </button>
                                                            <button type="button" disabled={isBusy} onClick={() => handleSaveActualItems(voucher)}>
                                                                Save actual items
                                                            </button>
                                                        </div>
                                                    </div>
                                                    {voucher.purchase_discrepancies?.length > 0 && (
                                                        <div role="status" style={{ marginTop: 8, color: '#991b1b' }}>
                                                            <strong>{voucher.purchase_discrepancies.length} discrepancy(s)</strong>
                                                            <ul style={{ margin: '4px 0', paddingLeft: 18 }}>
                                                                {voucher.purchase_discrepancies.map((discrepancy, index) => (
                                                                    <li key={`${discrepancy.type}-${index}`}>{discrepancy.message}</li>
                                                                ))}
                                                            </ul>
                                                        </div>
                                                    )}
                                                </section>
                                            )}
                                        </td>
                                        <td style={{ padding: '12px 8px' }}>
                                            <div>Spent: {formatKes(voucher.actual_spent)}</div>
                                            <div>Unaccounted: {formatKes(voucher.unaccounted_variance)}</div>
                                            <div>Change returned: {formatKes(voucher.change_returned)}</div>
                                        </td>
                                        <td style={{ padding: '12px 8px' }}>{voucher.etims_cu_invoice_no || 'Missing'}</td>
                                        <td style={{ padding: '12px 8px' }}>
                                            <strong>{voucher.ap_audit_status}</strong>
                                            {voucher.ap_audit_notes && <div>{voucher.ap_audit_notes}</div>}
                                            {voucher.ap_auditor_name && <div>Reviewed by {voucher.ap_auditor_name}</div>}
                                            {isLinked && <div>AP bill linked</div>}
                                        </td>
                                        <td style={{ padding: '12px 8px', minWidth: 240 }}>
                                            {!isLinked && (
                                                <>
                                                    <label>
                                                        Review note
                                                        <textarea
                                                            aria-label={`Review note for ${voucher.voucher_no}`}
                                                            maxLength={2000}
                                                            value={notes[voucher.id] || ''}
                                                            onChange={(event) => setNotes((current) => ({ ...current, [voucher.id]: event.target.value }))}
                                                            rows={2}
                                                            style={{ display: 'block', width: '100%', margin: '4px 0 8px' }}
                                                        />
                                                    </label>
                                                    <button
                                                        type="button"
                                                        disabled={isBusy || voucher.purchase_discrepancies?.length > 0}
                                                        onClick={() => handlePcAuditDecision(voucher, 'Audit Passed')}
                                                    >
                                                        Pass audit
                                                    </button>{' '}
                                                    <button
                                                        type="button"
                                                        disabled={isBusy}
                                                        onClick={() => handlePcAuditDecision(voucher, 'Discrepancy Flagged')}
                                                    >
                                                        Flag discrepancy
                                                    </button>
                                                    {voucher.ap_audit_status === 'Audit Passed' && (
                                                        <>
                                                            <label>
                                                                Supplier
                                                                <input
                                                                    aria-label={`Supplier for ${voucher.voucher_no}`}
                                                                    maxLength={140}
                                                                    value={supplierNames[voucher.id] || ''}
                                                                    onChange={(event) => setSupplierNames((current) => ({ ...current, [voucher.id]: event.target.value }))}
                                                                    style={{ display: 'block', width: '100%', margin: '4px 0 8px' }}
                                                                />
                                                            </label>
                                                            <label>
                                                                Expense type
                                                                <select
                                                                    aria-label={`Expense type for ${voucher.voucher_no}`}
                                                                    value={expenseTypes[voucher.id] || 'Spares & Consumables'}
                                                                    onChange={(event) => setExpenseTypes((current) => ({ ...current, [voucher.id]: event.target.value }))}
                                                                    style={{ display: 'block', width: '100%', margin: '4px 0 8px' }}
                                                                >
                                                                    <option>Spares &amp; Consumables</option>
                                                                    <option>Fuel &amp; Lubricants</option>
                                                                    <option>Repairs &amp; Maintenance</option>
                                                                    <option>Travel &amp; Accommodation</option>
                                                                    <option>Other</option>
                                                                </select>
                                                            </label>
                                                            <button type="button" disabled={isBusy} onClick={() => handleLinkApBill(voucher)}>
                                                                Link paid AP bill
                                                            </button>
                                                        </>
                                                    )}
                                                </>
                                            )}
                                        </td>
                                    </tr>
                                );
                            })}
                            {vouchers.length === 0 && (
                                <tr><td colSpan="6" style={{ padding: 16 }}>No reconciled petty cash vouchers match this filter.</td></tr>
                            )}
                        </tbody>
                    </table>
                )}
                {!loading && (
                    <footer style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, marginTop: 12 }}>
                        <span>
                            {total === 0 ? 'No vouchers' : `Showing ${(page - 1) * 100 + 1}–${Math.min(page * 100, total)} of ${total}`}
                        </span>
                        <div>
                            <button type="button" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>Previous</button>{' '}
                            <button type="button" disabled={page * 100 >= total} onClick={() => setPage((current) => current + 1)}>Next</button>
                        </div>
                    </footer>
                )}
            </section>
        </main>
    );
}
