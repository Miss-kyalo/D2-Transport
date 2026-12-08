import { useState, useEffect } from 'react';
import api from '../api';

export default function BossControlsSuite() {
    const [tab, setTab] = useState('approvals');
    const [approvals, setApprovals] = useState([]);
    const [comparisons, setComparisons] = useState([]);
    const [pettyCashComparisons, setPettyCashComparisons] = useState([]);
    const [lifespanLogs, setLifespanLogs] = useState([]);
    const [vehicles, setVehicles] = useState([]);
    const [message, setMessage] = useState('');
    const [error, setError] = useState('');

    const [reqForm, setReqForm] = useState({
        item_name: '',
        category: 'Spares & Consumables',
        department_source: 'GARAGE',
        supplier_name: '',
        quantity: 1,
        unit_price: '',
        currency: 'KES',
        reason_needed: ''
    });

    const [perfForm, setPerfForm] = useState({
        display_item_name: '',
        store_name: '',
        category: 'Spares & Consumables',
        unit_price: '',
        currency: 'KES',
        etims_ref: '',
        observed_lifespan_days: '',
        observed_lifespan_km: '',
        failure_or_quality_notes: ''
    });

    const [lifeForm, setLifeForm] = useState({
        vehicle_id: '',
        vehicle_role: 'TRACTOR',
        part_name: '',
        sku_or_part_no: '',
        store_or_brand: '',
        fitted_date: new Date().toISOString().slice(0, 10),
        fitted_odometer_km: '',
        replaced_date: '',
        replaced_odometer_km: '',
        reason_for_fault: '',
        reason_for_change: ''
    });

    const loadAll = async () => {
        try {
            const canViewPurchases = ['Admin', 'Boss'].includes(localStorage.getItem('role'));
            const [appRes, advRes, lifeRes, purchaseRes, vehRes] = await Promise.all([
                api.get('/boss-controls/purchase-approvals'),
                api.get('/boss-controls/store-advisor'),
                api.get('/boss-controls/vehicle-lifespan'),
                canViewPurchases
                    ? api.get('/boss-controls/petty-cash-purchase-comparison')
                    : Promise.resolve({ data: { records: [] } }),
                api.get('/vehicles').catch(() => ({ data: { vehicles: [] } }))
            ]);
            setApprovals(appRes.data.requests || []);
            setComparisons(advRes.data.comparisons || []);
            setLifespanLogs(lifeRes.data.records || []);
            setPettyCashComparisons(purchaseRes.data.records || []);
            setVehicles(vehRes.data.vehicles || vehRes.data || []);
        } catch (err) {
            setError(err.response?.data?.error || 'Failed to load boss control records.');
        }
    };

    useEffect(() => {
        let active = true;
        const canViewPurchases = ['Admin', 'Boss'].includes(localStorage.getItem('role'));
        Promise.all([
            api.get('/boss-controls/purchase-approvals'),
            api.get('/boss-controls/store-advisor'),
            api.get('/boss-controls/vehicle-lifespan'),
            canViewPurchases
                ? api.get('/boss-controls/petty-cash-purchase-comparison')
                : Promise.resolve({ data: { records: [] } }),
            api.get('/vehicles').catch(() => ({ data: { vehicles: [] } }))
        ])
            .then(([appRes, advRes, lifeRes, purchaseRes, vehRes]) => {
                if (!active) return;
                setApprovals(appRes.data.requests || []);
                setComparisons(advRes.data.comparisons || []);
                setLifespanLogs(lifeRes.data.records || []);
                setPettyCashComparisons(purchaseRes.data.records || []);
                setVehicles(vehRes.data.vehicles || vehRes.data || []);
            })
            .catch((err) => {
                if (active) setError(err.response?.data?.error || 'Failed to load boss control records.');
            });
        return () => { active = false; };
    }, []);

    const handleCreateRequest = async (e) => {
        e.preventDefault();
        setError('');
        setMessage('');
        try {
            const res = await api.post('/boss-controls/purchase-approvals', reqForm);
            setMessage(res.data.message);
            setReqForm({ item_name: '', category: 'Spares & Consumables', department_source: 'GARAGE', supplier_name: '', quantity: 1, unit_price: '', currency: 'KES', reason_needed: '' });
            loadAll();
        } catch (err) {
            setError(err.response?.data?.error || 'Failed to submit request.');
        }
    };

    const handleDecision = async (id, decision) => {
        const notes = window.prompt(`Optional note for ${decision}:`, '');
        try {
            const res = await api.patch(`/boss-controls/purchase-approvals/${id}/decision`, { decision, review_notes: notes || '' });
            setMessage(res.data.message);
            loadAll();
        } catch (err) {
            setError(err.response?.data?.error || 'Failed to update approval.');
        }
    };

    const handleAddPerf = async (e) => {
        e.preventDefault();
        setError('');
        setMessage('');
        try {
            const res = await api.post('/boss-controls/store-performance', perfForm);
            setMessage(res.data.message);
            setPerfForm({ display_item_name: '', store_name: '', category: 'Spares & Consumables', unit_price: '', currency: 'KES', etims_ref: '', observed_lifespan_days: '', observed_lifespan_km: '', failure_or_quality_notes: '' });
            loadAll();
        } catch (err) {
            setError(err.response?.data?.error || 'Failed to log store price & durability.');
        }
    };

    const handleAddLifespan = async (e) => {
        e.preventDefault();
        setError('');
        setMessage('');
        try {
            const res = await api.post('/boss-controls/vehicle-lifespan', lifeForm);
            setMessage(res.data.message);
            setLifeForm({ ...lifeForm, part_name: '', sku_or_part_no: '', store_or_brand: '', fitted_odometer_km: '', replaced_date: '', replaced_odometer_km: '', reason_for_fault: '', reason_for_change: '' });
            loadAll();
        } catch (err) {
            setError(err.response?.data?.error || 'Failed to save part lifespan log.');
        }
    };

    const pendingCount = approvals.filter((a) => a.status === 'Pending').length;
    const canViewPurchases = ['Admin', 'Boss'].includes(localStorage.getItem('role'));

    return (
        <div style={{ backgroundColor: '#faf9f5', minHeight: '100vh', padding: '24px', fontFamily: 'Inter, system-ui, sans-serif', color: '#14281d' }}>
            <div style={{ maxWidth: '1360px', margin: '0 auto' }}>
                <div style={{ backgroundColor: '#143628', color: '#f4f1ea', padding: '22px 26px', borderRadius: '12px', marginBottom: '20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px' }}>
                    <div>
                        <div style={{ fontSize: '11px', fontWeight: 700, letterSpacing: '0.08em', color: '#d4af37' }}>
                            BOSS APPROVALS • STORE PRICE & DURABILITY ADVISOR • RIG PART LIFESPAN
                        </div>
                        <h1 style={{ margin: '4px 0 0', fontSize: '24px' }}>Purchasing Approvals, Store Intelligence & Rig Lifespan Ledger</h1>
                    </div>

                    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                        {[
                            { id: 'approvals', label: `Pending Approvals (${pendingCount})` },
                            { id: 'advisor', label: 'Store Price & Durability Advisor' },
                            { id: 'lifespan', label: 'Truck & Trailer Part Lifespan' },
                            ...(canViewPurchases ? [{ id: 'purchases', label: 'Petty Cash: Planned vs Bought' }] : [])
                        ].map((t) => (
                            <button
                                key={t.id}
                                type="button"
                                onClick={() => setTab(t.id)}
                                style={{
                                    padding: '9px 14px',
                                    borderRadius: '6px',
                                    border: '1px solid #2d5a44',
                                    backgroundColor: tab === t.id ? '#d4af37' : '#1b4332',
                                    color: tab === t.id ? '#14281d' : '#f4f1ea',
                                    fontWeight: 700,
                                    fontSize: '12px',
                                    cursor: 'pointer'
                                }}
                            >
                                {t.label}
                            </button>
                        ))}
                    </div>
                </div>

                {error && <div style={{ padding: '12px', backgroundColor: '#fee2e2', color: '#991b1b', borderRadius: '8px', marginBottom: '14px' }}>{error}</div>}
                {message && <div style={{ padding: '12px', backgroundColor: '#dcfce7', color: '#14532d', borderRadius: '8px', marginBottom: '14px' }}>{message}</div>}

                {/* 1. BOSS PURCHASE APPROVALS */}
                {tab === 'approvals' && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.5fr', gap: '20px', alignItems: 'start' }}>
                        <form onSubmit={handleCreateRequest} style={{ backgroundColor: '#fff', border: '1px solid #d6d3c9', borderRadius: '10px', padding: '18px' }}>
                            <h3 style={{ marginTop: 0 }}>Submit Purchase Request for Boss Approval</h3>
                            <div style={{ display: 'grid', gap: '8px' }}>
                                <input required placeholder="Item / Spare / Admin Supply Name" value={reqForm.item_name} onChange={(e) => setReqForm({ ...reqForm, item_name: e.target.value })} style={{ padding: '8px' }} />
                                <input required placeholder="Store / Supplier Name" value={reqForm.supplier_name} onChange={(e) => setReqForm({ ...reqForm, supplier_name: e.target.value })} style={{ padding: '8px' }} />
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                                    <input type="number" step="0.5" required placeholder="Quantity" value={reqForm.quantity} onChange={(e) => setReqForm({ ...reqForm, quantity: e.target.value })} style={{ padding: '8px' }} />
                                    <input type="number" step="0.01" required placeholder="Unit Price (KES)" value={reqForm.unit_price} onChange={(e) => setReqForm({ ...reqForm, unit_price: e.target.value })} style={{ padding: '8px' }} />
                                </div>
                                <textarea rows={2} required placeholder="Why this purchase is needed..." value={reqForm.reason_needed} onChange={(e) => setReqForm({ ...reqForm, reason_needed: e.target.value })} style={{ padding: '8px' }} />
                                <button type="submit" style={{ padding: '10px', backgroundColor: '#143628', color: '#fff', border: 'none', borderRadius: '6px', fontWeight: 700 }}>
                                    Send for Approval
                                </button>
                            </div>
                        </form>

                        <div style={{ backgroundColor: '#fff', border: '1px solid #d6d3c9', borderRadius: '10px', padding: '18px' }}>
                            <h3 style={{ marginTop: 0 }}>Boss Purchase Approval Queue</h3>
                            {approvals.map((r) => (
                                <div key={r.id} style={{ borderTop: '1px solid #e5e7eb', padding: '12px 0', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', fontSize: '13px' }}>
                                    <div>
                                        <strong>{r.request_no}</strong> • {r.item_name} ({r.quantity} × {r.currency} {Number(r.unit_price).toLocaleString()} = <strong>{r.currency} {Number(r.total_amount).toLocaleString()}</strong>)
                                        <div style={{ fontSize: '12px', color: '#52665a' }}>Supplier: {r.supplier_name} • Reason: {r.reason_needed} • By: {r.requester_name || 'Staff'}</div>
                                    </div>
                                    {r.status === 'Pending' ? (
                                        <div style={{ display: 'flex', gap: '6px' }}>
                                            <button type="button" onClick={() => handleDecision(r.id, 'Approved')} style={{ padding: '6px 10px', backgroundColor: '#15803d', color: '#fff', border: 'none', borderRadius: '5px', cursor: 'pointer', fontWeight: 700 }}>
                                                Approve
                                            </button>
                                            <button type="button" onClick={() => handleDecision(r.id, 'Rejected')} style={{ padding: '6px 10px', backgroundColor: '#b91c1c', color: '#fff', border: 'none', borderRadius: '5px', cursor: 'pointer', fontWeight: 700 }}>
                                                Reject
                                            </button>
                                        </div>
                                    ) : (
                                        <span style={{ fontWeight: 800, color: r.status === 'Approved' ? '#15803d' : '#b91c1c' }}>{r.status}</span>
                                    )}
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                {/* 2. STORE PRICE & DURABILITY ADVISOR */}
                {tab === 'advisor' && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.6fr', gap: '20px', alignItems: 'start' }}>
                        <form onSubmit={handleAddPerf} style={{ backgroundColor: '#fff', border: '1px solid #d6d3c9', borderRadius: '10px', padding: '18px' }}>
                            <h3 style={{ marginTop: 0 }}>Log Store Price & Observed Lifespan</h3>
                            <div style={{ display: 'grid', gap: '8px' }}>
                                <input required placeholder="Item Name (e.g. Brake Chamber Diaphragm)" value={perfForm.display_item_name} onChange={(e) => setPerfForm({ ...perfForm, display_item_name: e.target.value })} style={{ padding: '8px' }} />
                                <input required placeholder="Store / Shop Name" value={perfForm.store_name} onChange={(e) => setPerfForm({ ...perfForm, store_name: e.target.value })} style={{ padding: '8px' }} />
                                <input type="number" step="0.01" required placeholder="Unit Price Bought At (KES)" value={perfForm.unit_price} onChange={(e) => setPerfForm({ ...perfForm, unit_price: e.target.value })} style={{ padding: '8px' }} />
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                                    <input type="number" placeholder="Lifespan (Days, optional)" value={perfForm.observed_lifespan_days} onChange={(e) => setPerfForm({ ...perfForm, observed_lifespan_days: e.target.value })} style={{ padding: '8px' }} />
                                    <input type="number" placeholder="Lifespan (KM, optional)" value={perfForm.observed_lifespan_km} onChange={(e) => setPerfForm({ ...perfForm, observed_lifespan_km: e.target.value })} style={{ padding: '8px' }} />
                                </div>
                                <input placeholder="Quality / Failure Notes (e.g. lasted 45,000 km, no leak)" value={perfForm.failure_or_quality_notes} onChange={(e) => setPerfForm({ ...perfForm, failure_or_quality_notes: e.target.value })} style={{ padding: '8px' }} />
                                <button type="submit" style={{ padding: '10px', backgroundColor: '#143628', color: '#fff', border: 'none', borderRadius: '6px', fontWeight: 700 }}>
                                    Record Store Benchmark
                                </button>
                            </div>
                        </form>

                        <div style={{ display: 'grid', gap: '12px' }}>
                            {comparisons.map((c) => (
                                <div key={c.item_name} style={{ backgroundColor: '#fff', border: '1px solid #d6d3c9', borderRadius: '10px', padding: '16px' }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                        <h4 style={{ margin: 0 }}>{c.item_name}</h4>
                                        <span style={{ fontSize: '12px', fontWeight: 700, color: '#15803d' }}>Recommended: {c.best_store}</span>
                                    </div>
                                    <p style={{ margin: '6px 0 10px', fontSize: '12px', color: '#334155', backgroundColor: '#f8fafc', padding: '8px', borderRadius: '6px' }}>
                                        <strong>Auto-Advisor:</strong> {c.recommendation}
                                    </p>
                                    <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px' }}>
                                        <thead>
                                            <tr style={{ borderBottom: '1px solid #cbd5e1', textAlign: 'left' }}>
                                                <th style={{ padding: '6px' }}>Store</th>
                                                <th style={{ padding: '6px' }}>Avg Price</th>
                                                <th style={{ padding: '6px' }}>Avg Lifespan</th>
                                                <th style={{ padding: '6px' }}>Cost / 1,000 km or Day</th>
                                            </tr>
                                        </thead>
                                        <tbody>
                                            {c.stores.map((s) => (
                                                <tr key={s.store_name} style={{ borderBottom: '1px solid #f1f5f9' }}>
                                                    <td style={{ padding: '6px', fontWeight: s.store_name === c.best_store ? 700 : 400 }}>{s.store_name}</td>
                                                    <td style={{ padding: '6px' }}>{c.currency} {s.avg_price.toLocaleString()}</td>
                                                    <td style={{ padding: '6px' }}>{s.avg_km ? `${s.avg_km.toLocaleString()} km` : s.avg_days ? `${s.avg_days} days` : '—'}</td>
                                                    <td style={{ padding: '6px' }}>{s.cost_per_1000_km ? `${c.currency} ${s.cost_per_1000_km}/1k km` : s.cost_per_day ? `${c.currency} ${s.cost_per_day}/day` : '—'}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            ))}
                        </div>
                    </div>
                )}

                {/* 3. TRUCK & TRAILER PART LIFESPAN, FAULT & CHANGE REASON */}
                {tab === 'lifespan' && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1.6fr', gap: '20px', alignItems: 'start' }}>
                        <form onSubmit={handleAddLifespan} style={{ backgroundColor: '#fff', border: '1px solid #d6d3c9', borderRadius: '10px', padding: '18px' }}>
                            <h3 style={{ marginTop: 0 }}>Log Rig Part Change & Service Lifespan</h3>
                            <div style={{ display: 'grid', gap: '8px' }}>
                                <select required value={lifeForm.vehicle_id} onChange={(e) => setLifeForm({ ...lifeForm, vehicle_id: e.target.value })} style={{ padding: '8px' }}>
                                    <option value="">-- Select Tractor or Trailer --</option>
                                    {vehicles.map((v) => (
                                        <option key={v.id} value={v.id}>{v.plate_number} ({v.unit_type} - {v.make})</option>
                                    ))}
                                </select>
                                <input required placeholder="Part Changed (e.g. Rear Axle Air Spring / Brake Drum)" value={lifeForm.part_name} onChange={(e) => setLifeForm({ ...lifeForm, part_name: e.target.value })} style={{ padding: '8px' }} />
                                <input placeholder="Store / Brand (optional)" value={lifeForm.store_or_brand} onChange={(e) => setLifeForm({ ...lifeForm, store_or_brand: e.target.value })} style={{ padding: '8px' }} />
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
                                    <input type="date" value={lifeForm.fitted_date} onChange={(e) => setLifeForm({ ...lifeForm, fitted_date: e.target.value })} style={{ padding: '8px' }} />
                                    <input type="number" placeholder="Fitted Odometer KM" value={lifeForm.fitted_odometer_km} onChange={(e) => setLifeForm({ ...lifeForm, fitted_odometer_km: e.target.value })} style={{ padding: '8px' }} />
                                    <input type="date" value={lifeForm.replaced_date} onChange={(e) => setLifeForm({ ...lifeForm, replaced_date: e.target.value })} style={{ padding: '8px' }} />
                                    <input type="number" placeholder="Replaced Odometer KM (if changed)" value={lifeForm.replaced_odometer_km} onChange={(e) => setLifeForm({ ...lifeForm, replaced_odometer_km: e.target.value })} style={{ padding: '8px' }} />
                                </div>
                                <input required placeholder="Reason for Fault (e.g. Air leak / uneven wear / overheating)" value={lifeForm.reason_for_fault} onChange={(e) => setLifeForm({ ...lifeForm, reason_for_fault: e.target.value })} style={{ padding: '8px' }} />
                                <input required placeholder="Reason for Change (e.g. Worn past limit / seized / cracked)" value={lifeForm.reason_for_change} onChange={(e) => setLifeForm({ ...lifeForm, reason_for_change: e.target.value })} style={{ padding: '8px' }} />
                                <button type="submit" style={{ padding: '10px', backgroundColor: '#143628', color: '#fff', border: 'none', borderRadius: '6px', fontWeight: 700 }}>
                                    Save Part History
                                </button>
                            </div>
                        </form>

                        <div style={{ backgroundColor: '#fff', border: '1px solid #d6d3c9', borderRadius: '10px', padding: '18px', overflowX: 'auto' }}>
                            <h3 style={{ marginTop: 0 }}>Tractor & Trailer Component Lifespan Ledger</h3>
                            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '12px', textAlign: 'left' }}>
                                <thead>
                                    <tr style={{ backgroundColor: '#eef2ee', borderBottom: '2px solid #143628' }}>
                                        <th style={{ padding: '8px' }}>Rig & Part</th>
                                        <th style={{ padding: '8px' }}>How Long It Served</th>
                                        <th style={{ padding: '8px' }}>Reason for Fault</th>
                                        <th style={{ padding: '8px' }}>Reason for Change</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {lifespanLogs.map((l) => (
                                        <tr key={l.id} style={{ borderBottom: '1px solid #e5e7eb' }}>
                                            <td style={{ padding: '8px' }}>
                                                <strong>{l.plate_number}</strong> • {l.part_name}
                                                <div style={{ color: '#64748b', fontSize: '11px' }}>Fitted {new Date(l.fitted_date).toLocaleDateString()} • {l.store_or_brand || '—'}</div>
                                            </td>
                                            <td style={{ padding: '8px', fontWeight: 700 }}>
                                                {l.service_km !== null ? `${Number(l.service_km).toLocaleString()} km` : 'Active'}
                                                {l.service_days !== null ? ` (${l.service_days}d)` : ''}
                                            </td>
                                            <td style={{ padding: '8px' }}>{l.reason_for_fault}</td>
                                            <td style={{ padding: '8px' }}>{l.reason_for_change}</td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    </div>
                )}

                {tab === 'purchases' && canViewPurchases && (
                    <section style={{ backgroundColor: '#fff', border: '1px solid #d6d3c9', borderRadius: '10px', padding: '18px', overflowX: 'auto' }}>
                        <h2 style={{ marginTop: 0 }}>Petty Cash Purchase Comparison</h2>
                        <p style={{ marginTop: 0, color: '#52665a' }}>
                            Latest {pettyCashComparisons.length} reconciled vouchers. Planned lines are compared with AP-recorded purchases.
                        </p>
                        <table style={{ width: '100%', minWidth: 850, borderCollapse: 'collapse', textAlign: 'left' }}>
                            <thead>
                                <tr style={{ backgroundColor: '#eef2ee' }}>
                                    <th style={{ padding: 8 }}>Voucher / requester</th>
                                    <th style={{ padding: 8 }}>Planned items</th>
                                    <th style={{ padding: 8 }}>Actual items</th>
                                    <th style={{ padding: 8 }}>Discrepancies</th>
                                </tr>
                            </thead>
                            <tbody>
                                {pettyCashComparisons.map((record) => (
                                    <tr key={record.id} style={{ borderTop: '1px solid #e5e7eb', verticalAlign: 'top' }}>
                                        <td style={{ padding: 8 }}>
                                            <strong>{record.voucher_no}</strong>
                                            <div>{record.requester_name || 'Unknown requester'}</div>
                                            <div>{record.purpose}</div>
                                            <div>Spent: KES {Number(record.actual_spent || 0).toLocaleString()}</div>
                                        </td>
                                        <td style={{ padding: 8 }}>
                                            {(record.requested_purchase_items || []).length
                                                ? record.requested_purchase_items.map((item) => (
                                                    <div key={item.id}>{item.item_name} × {item.requested_quantity}{item.expected_unit_price !== null ? ` @ KES ${item.expected_unit_price}` : ''}</div>
                                                ))
                                                : <span>{record.items_requested || 'No structured planned lines'}</span>}
                                        </td>
                                        <td style={{ padding: 8 }}>
                                            {(record.actual_purchase_items || []).length
                                                ? record.actual_purchase_items.map((item) => (
                                                    <div key={item.id}>
                                                        {item.item_name} × {item.actual_quantity} @ KES {item.actual_unit_price}
                                                        <div style={{ color: '#52665a', fontSize: 12 }}>{item.supplier_name}</div>
                                                    </div>
                                                ))
                                                : <span>{record.items_bought || 'No actual line items recorded'}</span>}
                                        </td>
                                        <td style={{ padding: 8, color: record.purchase_discrepancies?.length ? '#991b1b' : '#166534' }}>
                                            {record.purchase_discrepancies?.length
                                                ? <ul style={{ margin: 0, paddingLeft: 18 }}>{record.purchase_discrepancies.map((issue, index) => <li key={`${issue.type}-${index}`}>{issue.message}</li>)}</ul>
                                                : 'No recorded line-item discrepancies'}
                                        </td>
                                    </tr>
                                ))}
                                {pettyCashComparisons.length === 0 && (
                                    <tr><td colSpan="4" style={{ padding: 16 }}>No reconciled petty cash vouchers found.</td></tr>
                                )}
                            </tbody>
                        </table>
                    </section>
                )}
            </div>
        </div>
    );
}