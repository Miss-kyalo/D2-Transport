import { useEffect, useState } from 'react';
import api from '../api';
import { downloadDocument } from '../lib/downloadDocument';

const fieldStyle = {
    display: 'block',
    boxSizing: 'border-box',
    width: '100%',
    marginTop: '4px',
    padding: '9px'
};

const complianceLabels = {
    CURRENT: 'Current',
    DUE_SOON: 'Due within 30 days',
    EXPIRED: 'Expired',
    NO_RECORDS: 'No active records'
};

function getTruckComplianceStatus(documents) {
    const activeDocuments = documents.filter((document) => document.is_active);
    if (!activeDocuments.length) return 'NO_RECORDS';
    if (activeDocuments.some((document) => document.compliance_status === 'EXPIRED')) return 'EXPIRED';
    if (activeDocuments.some((document) => document.compliance_status === 'DUE_SOON')) return 'DUE_SOON';
    return 'CURRENT';
}

export default function FleetCompliance() {
    const [trucks, setTrucks] = useState([]);
    const [fleetRecords, setFleetRecords] = useState([]);
    const [selectedTruckId, setSelectedTruckId] = useState('');
    const [search, setSearch] = useState('');
    const [statusFilter, setStatusFilter] = useState('ALL');
    const [documents, setDocuments] = useState([]);
    const [plateNumber, setPlateNumber] = useState('');
    const [model, setModel] = useState('');
    const [capacityTons, setCapacityTons] = useState('');
    const [docType, setDocType] = useState('');
    const [certificateNumber, setCertificateNumber] = useState('');
    const [issueDate, setIssueDate] = useState('');
    const [expiryDate, setExpiryDate] = useState('');
    const [error, setError] = useState('');
    const [message, setMessage] = useState('');
    const [importErrors, setImportErrors] = useState([]);
    const [workbook, setWorkbook] = useState(null);
    const [fileInputKey, setFileInputKey] = useState(0);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        let isCurrent = true;

        api.get('/trucks/compliance/overview')
            .then((response) => {
                if (!isCurrent) return;
                const records = response.data.trucks || [];
                setFleetRecords(records);
                setTrucks(records);
            })
            .catch((requestError) => {
                if (isCurrent) setError(requestError.response?.data?.error || 'Failed to load trucks.');
            })
            .finally(() => {
                if (isCurrent) setLoading(false);
            });

        return () => {
            isCurrent = false;
        };
    }, []);

    useEffect(() => {
        if (!selectedTruckId) return undefined;
        let isCurrent = true;

        api.get(`/trucks/${selectedTruckId}/compliance`)
            .then((response) => {
                if (isCurrent) setDocuments(response.data);
            })
            .catch((requestError) => {
                if (isCurrent) setError(requestError.response?.data?.error || 'Failed to load compliance documents.');
            });

        return () => {
            isCurrent = false;
        };
    }, [selectedTruckId]);

    const handleAddTruck = async (event) => {
        event.preventDefault();
        setError('');
        setMessage('');
        setSaving(true);
        try {
            const response = await api.post('/trucks', {
                plate_number: plateNumber,
                model,
                capacity_tons: capacityTons
            });
            const overviewResponse = await api.get('/trucks/compliance/overview');
            setFleetRecords(overviewResponse.data.trucks || []);
            setTrucks(overviewResponse.data.trucks || []);
            setSelectedTruckId(String(response.data.truck.id));
            setPlateNumber('');
            setModel('');
            setCapacityTons('');
            setMessage('Truck added successfully.');
        } catch (requestError) {
            setError(requestError.response?.data?.error || 'Failed to add truck.');
        } finally {
            setSaving(false);
        }
    };

    const handleUploadDocument = async (event) => {
        event.preventDefault();
        setError('');
        setMessage('');

        const formData = new FormData(event.currentTarget);
        setSaving(true);
        try {
            await api.post(`/trucks/${selectedTruckId}/compliance`, formData);
            const [response, overviewResponse] = await Promise.all([
                api.get(`/trucks/${selectedTruckId}/compliance`),
                api.get('/trucks/compliance/overview')
            ]);
            setDocuments(response.data);
            setFleetRecords(overviewResponse.data.trucks || []);
            setTrucks(overviewResponse.data.trucks || []);
            setDocType('');
            setCertificateNumber('');
            setIssueDate('');
            setExpiryDate('');
            event.currentTarget.reset();
            setMessage('Compliance document uploaded.');
        } catch (requestError) {
            setError(requestError.response?.data?.error || 'Failed to upload compliance document.');
        } finally {
            setSaving(false);
        }
    };

    const handleDownloadTemplate = async () => {
        setError('');
        try {
            const response = await api.get('/trucks/import/template', { responseType: 'blob' });
            const url = URL.createObjectURL(response.data);
            const link = document.createElement('a');
            link.href = url;
            link.download = 'truck-import-template.xlsx';
            link.click();
            URL.revokeObjectURL(url);
        } catch (requestError) {
            setError(requestError.response?.data?.error || 'Failed to download the truck import template.');
        }
    };

    const handleImportTrucks = async (event) => {
        event.preventDefault();
        if (!workbook) return;
        setError('');
        setMessage('');
        setImportErrors([]);
        setSaving(true);
        const formData = new FormData();
        formData.append('workbook', workbook);
        try {
            const response = await api.post('/trucks/import', formData);
            setMessage(response.data.message);
            setWorkbook(null);
            setFileInputKey((key) => key + 1);
            const overviewResponse = await api.get('/trucks/compliance/overview');
            setFleetRecords(overviewResponse.data.trucks || []);
            setTrucks(overviewResponse.data.trucks || []);
        } catch (requestError) {
            setError(requestError.response?.data?.error || 'Failed to import trucks.');
            setImportErrors(requestError.response?.data?.errors || []);
        } finally {
            setSaving(false);
        }
    };

    const fleetRows = fleetRecords.map((truck) => {
        const documents = truck.documents || [];
        const activeDocuments = documents.filter((document) => document.is_active);
        const status = getTruckComplianceStatus(documents);
        const nextExpiry = activeDocuments
            .filter((document) => document.compliance_status !== 'EXPIRED')
            .sort((left, right) => String(left.expiry_date).localeCompare(String(right.expiry_date)))[0]?.expiry_date || null;
        return { ...truck, documents, activeDocuments, status, nextExpiry };
    });
    const statusCounts = fleetRows.reduce((counts, truck) => ({
        ...counts,
        [truck.status]: (counts[truck.status] || 0) + 1
    }), {});
    const visibleFleet = fleetRows.filter((truck) => {
        const matchesSearch = `${truck.plate_number} ${truck.model}`.toLowerCase().includes(search.trim().toLowerCase());
        const matchesStatus = statusFilter === 'ALL' || truck.status === statusFilter;
        return matchesSearch && matchesStatus;
    });

    return (
        <main style={{ maxWidth: '1000px', margin: '30px auto', padding: '24px', fontFamily: 'sans-serif' }}>
            <h1>Fleet & Compliance</h1>
            {error && <p role="alert" style={{ color: '#b91c1c' }}>{error}</p>}
            {importErrors.length > 0 && <ul style={{ color: '#b91c1c' }}>{importErrors.map((item, index) => <li key={index}>{item}</li>)}</ul>}
            {message && <p role="status" style={{ color: '#166534' }}>{message}</p>}

            <section style={{ marginBottom: '30px' }}>
                <h2>Import trucks from Excel</h2>
                <p>Download the template and fill the Trucks sheet. The Example sheet shows the expected format. A file with errors or duplicate plates is rejected without importing any trucks.</p>
                <button type="button" onClick={handleDownloadTemplate} disabled={saving}>Download template and example</button>
                <form onSubmit={handleImportTrucks} style={{ marginTop: '12px' }}>
                    <label>
                        Excel workbook (.xlsx, up to 5 MB and 1,000 trucks)
                        <input key={fileInputKey} type="file" accept=".xlsx" required onChange={(event) => setWorkbook(event.target.files[0] || null)} style={fieldStyle} />
                    </label>
                    <button type="submit" disabled={saving || !workbook} style={{ marginTop: '12px' }}>Import trucks</button>
                </form>
            </section>

            <section style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: '24px' }}>
                <form onSubmit={handleAddTruck}>
                    <h2>Add truck</h2>
                    <label>
                        Plate number
                        <input required value={plateNumber} onChange={(event) => setPlateNumber(event.target.value)} style={fieldStyle} />
                    </label>
                    <label>
                        Model
                        <input required value={model} onChange={(event) => setModel(event.target.value)} style={fieldStyle} />
                    </label>
                    <label>
                        Capacity (tons)
                        <input required type="number" min="0.01" step="0.01" value={capacityTons} onChange={(event) => setCapacityTons(event.target.value)} style={fieldStyle} />
                    </label>
                    <button type="submit" disabled={saving} style={{ marginTop: '12px' }}>Add truck</button>
                </form>

                <form onSubmit={handleUploadDocument}>
                    <h2>Upload compliance certificate</h2>
                    <label>
                        Truck
                        <select required value={selectedTruckId} onChange={(event) => setSelectedTruckId(event.target.value)} style={fieldStyle}>
                            <option value="">Select a truck</option>
                            {trucks.map((truck) => (
                                <option key={truck.id} value={truck.id}>{truck.plate_number} — {truck.model}</option>
                            ))}
                        </select>
                    </label>
                    <label>
                        Document type
                        <select required value={docType} onChange={(event) => setDocType(event.target.value)} style={fieldStyle}>
                            <option value="">Select a certificate type</option>
                            <option value="Insurance">Insurance</option>
                            <option value="Speed Governor">Speed Governor</option>
                            <option value="Inspection">Inspection</option>
                            <option value="Driving License">Driving License</option>
                        </select>
                    </label>
                    <label>
                        Certificate number
                        <input required value={certificateNumber} onChange={(event) => setCertificateNumber(event.target.value)} style={fieldStyle} />
                    </label>
                    <label>
                        Issue date
                        <input required type="date" value={issueDate} onChange={(event) => setIssueDate(event.target.value)} style={fieldStyle} />
                    </label>
                    <label>
                        Expiry date
                        <input required type="date" value={expiryDate} onChange={(event) => setExpiryDate(event.target.value)} style={fieldStyle} />
                    </label>
                    <label>
                        Certificate file
                        <input required name="document_file" type="file" accept="image/*,.pdf" style={fieldStyle} />
                    </label>
                    <input type="hidden" name="doc_type" value={docType} />
                    <input type="hidden" name="certificate_number" value={certificateNumber} />
                    <input type="hidden" name="issue_date" value={issueDate} />
                    <input type="hidden" name="expiry_date" value={expiryDate} />
                    <button type="submit" disabled={saving || !selectedTruckId} style={{ marginTop: '12px' }}>
                        Upload certificate
                    </button>
                </form>
            </section>

            <section style={{ marginTop: '30px' }}>
                <h2>Fleet compliance overview</h2>
                <p>Records are grouped by vehicle; expired, soon-due, and superseded certificates are distinguished so upcoming actions are visible.</p>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10, margin: '14px 0' }}>
                    {[
                        ['Vehicles', fleetRows.length, '#1e293b'],
                        ['Current', statusCounts.CURRENT || 0, '#166534'],
                        ['Due within 30 days', statusCounts.DUE_SOON || 0, '#a16207'],
                        ['Expired', statusCounts.EXPIRED || 0, '#b91c1c'],
                        ['No active records', statusCounts.NO_RECORDS || 0, '#475569']
                    ].map(([label, count, color]) => (
                        <div key={label} style={{ border: '1px solid #d6d3c9', borderRadius: 8, padding: 12 }}>
                            <div style={{ fontSize: 12, color: '#52665a' }}>{label}</div>
                            <strong style={{ color, fontSize: 22 }}>{count}</strong>
                        </div>
                    ))}
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 10 }}>
                    <input
                        aria-label="Search fleet by plate or model"
                        placeholder="Search plate or model"
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                        style={{ padding: 8, minWidth: 200 }}
                    />
                    <select aria-label="Filter fleet by compliance status" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)} style={{ padding: 8 }}>
                        <option value="ALL">All compliance statuses</option>
                        <option value="CURRENT">Current</option>
                        <option value="DUE_SOON">Due within 30 days</option>
                        <option value="EXPIRED">Expired</option>
                        <option value="NO_RECORDS">No active records</option>
                    </select>
                </div>
                {loading ? <p>Loading trucks...</p> : trucks.length === 0 ? <p>No trucks have been added.</p> : (
                    <div style={{ overflowX: 'auto' }}>
                        <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', minWidth: 700 }}>
                            <thead>
                                <tr style={{ backgroundColor: '#f1f5f9' }}>
                                    <th style={{ padding: 9 }}>Vehicle</th>
                                    <th style={{ padding: 9 }}>Fleet status</th>
                                    <th style={{ padding: 9 }}>Active records</th>
                                    <th style={{ padding: 9 }}>Next expiry</th>
                                    <th style={{ padding: 9 }}>Action</th>
                                </tr>
                            </thead>
                            <tbody>
                                {visibleFleet.map((truck) => (
                                    <tr key={truck.id} style={{ borderTop: '1px solid #e2e8f0' }}>
                                        <td style={{ padding: 9 }}><strong>{truck.plate_number}</strong><div>{truck.model}</div></td>
                                        <td style={{ padding: 9, color: truck.status === 'EXPIRED' ? '#b91c1c' : truck.status === 'DUE_SOON' ? '#a16207' : truck.status === 'CURRENT' ? '#166534' : '#475569' }}>
                                            {complianceLabels[truck.status]}
                                        </td>
                                        <td style={{ padding: 9 }}>{truck.activeDocuments.length}</td>
                                        <td style={{ padding: 9 }}>{truck.nextExpiry ? new Date(`${truck.nextExpiry}T00:00:00`).toLocaleDateString() : '—'}</td>
                                        <td style={{ padding: 9 }}>
                                            <button type="button" onClick={() => setSelectedTruckId(String(truck.id))}>View records</button>
                                        </td>
                                    </tr>
                                ))}
                                {visibleFleet.length === 0 && <tr><td colSpan="5" style={{ padding: 12 }}>No vehicles match these filters.</td></tr>}
                            </tbody>
                        </table>
                    </div>
                )}
            </section>

            <section>
                <h2>Selected truck certificates</h2>
                {!selectedTruckId ? <p>Select a truck to view its certificates.</p> : documents.length === 0 ? (
                    <p>No compliance documents found for this truck.</p>
                ) : (
                    <ul>
                        {documents.map((document) => (
                            <li key={document.id}>
                                {document.doc_type} — {document.certificate_number} (expires {document.expiry_date}; {complianceLabels[document.compliance_status] || 'Superseded'}){' '}
                                <button type="button" onClick={() => downloadDocument(document.cloud_file_url).catch((err) => setError(err.message || 'Failed to download certificate.'))}>Download certificate</button>
                            </li>
                        ))}
                    </ul>
                )}
            </section>
        </main>
    );
}
