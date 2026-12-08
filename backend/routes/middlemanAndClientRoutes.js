const express = require('express');
const crypto = require('crypto');
const pool = require('../config/db');
const {
    requireAnyDomainRole,
    stripRestrictedFinanceFields,
    writeAuditLog
} = require('../middleware/domainAccessMiddleware');

const router = express.Router();

function resolveTenant(req) {
    return req.tenantId || req.user?.tenant_id || 'default_tenant';
}

function resolveRoles(req) {
    if (Array.isArray(req.userRoles) && req.userRoles.length) return req.userRoles;
    return req.user?.role ? [req.user.role] : [];
}

router.get(
    '/client/fleet',
    requireAnyDomainRole('Client', 'Manufacturer', 'SpotClient', 'Admin', 'Auditor'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const isPrivileged = actorRoles.includes('Admin') || actorRoles.includes('Auditor');
            const params = [tenantId];
            let ownerFilter = '';

            if (!isPrivileged) {
                params.push(req.user.id);
                ownerFilter = `AND (
                    t.manufacturer_id = $2
                    OR LOWER(t.consignee_phone) = LOWER((
                        SELECT phone_number FROM users WHERE id = $2 AND tenant_id = $1
                    ))
                )`;
            }

            const tripsRes = await pool.query(
                `SELECT t.id,
                        t.tracking_code,
                        tr.plate_number AS truck_registration,
                        t.current_location,
                        t.eta_timestamp,
                        t.delay_status,
                        t.delay_reason,
                        t.gps_status,
                        t.last_gps_ping,
                        t.status,
                        t.delivery_note_url
                 FROM trips t
                 LEFT JOIN trucks tr ON tr.id = t.truck_id AND tr.tenant_id = t.tenant_id
                 WHERE t.tenant_id = $1 ${ownerFilter}
                 ORDER BY t.id DESC`,
                params
            );

            const tripIds = tripsRes.rows.map((r) => r.id);
            const incidentsByTrip = {};

            if (tripIds.length > 0) {
                const incRes = await pool.query(
                    `SELECT id, trip_id, incident_type, location_name, description, created_at, resolved_at
                     FROM trip_incidents
                     WHERE tenant_id = $1 AND trip_id = ANY($2::int[])
                     ORDER BY created_at DESC`,
                    [tenantId, tripIds]
                );
                for (const row of incRes.rows) {
                    if (!incidentsByTrip[row.trip_id]) incidentsByTrip[row.trip_id] = [];
                    incidentsByTrip[row.trip_id].push(row);
                }
            }

            const fleet = tripsRes.rows.map((trip) => ({
                trip_id: trip.id,
                tracking_code: trip.tracking_code,
                truck_registration: trip.truck_registration,
                current_location: trip.current_location || 'In Transit',
                eta: trip.eta_timestamp,
                delay_status: trip.delay_status || 'OnTrack',
                delay_reason: trip.delay_reason || null,
                gps_fallback: trip.gps_status !== 'Active'
                    ? {
                        gps_status: trip.gps_status,
                        last_gps_ping: trip.last_gps_ping,
                        fallback_note: 'Live GPS unavailable; relying on checkpoint, dispatch, and incident updates.'
                    }
                    : null,
                clickable_incident_and_cargo_details: (incidentsByTrip[trip.id] || []).map((inc) => ({
                    incident_id: inc.id,
                    action_type: inc.incident_type,
                    location: inc.location_name,
                    steps_and_cargo_status: inc.description,
                    reported_at: inc.created_at,
                    resolved_at: inc.resolved_at
                })),
                pod_url: trip.delivery_note_url || null
            }));

            res.json(stripRestrictedFinanceFields({ fleet }, actorRoles));
        } catch (err) {
            next(err);
        }
    }
);

router.get(
    '/client/contacts',
    requireAnyDomainRole('Client', 'Manufacturer', 'SpotClient', 'Admin', 'Auditor'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const usersRes = await pool.query(
                `SELECT id, username, role, secondary_roles
                 FROM users
                 WHERE tenant_id = $1
                   AND role IN ('Driver', 'Accounts_Receivable', 'Admin', 'Boss')
                 ORDER BY role ASC, username ASC`,
                [tenantId]
            );

            const grouped = {
                Driver: [],
                Accounts_Receivable: [],
                Boss: []
            };

            for (const u of usersRes.rows) {
                const entry = { id: u.id, name: u.username, role: u.role };
                if (u.role === 'Driver') grouped.Driver.push(entry);
                if (u.role === 'Accounts_Receivable') grouped.Accounts_Receivable.push(entry);
                if (u.role === 'Admin' || u.role === 'Boss') {
                    grouped.Boss.push({ ...entry, display_role: 'Boss' });
                }
            }

            res.json({ roles: grouped });
        } catch (err) {
            next(err);
        }
    }
);

router.post(
    '/client/messages',
    requireAnyDomainRole('Client', 'Manufacturer', 'SpotClient', 'Admin'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { target_role, recipient_id, trip_id, message } = req.body || {};

            if (!target_role || !recipient_id || typeof message !== 'string' || !message.trim()) {
                return res.status(400).json({ error: 'target_role, recipient_id, and message are required.' });
            }

            const recipientCheck = await pool.query(
                `SELECT id, role FROM users WHERE id = $1 AND tenant_id = $2`,
                [recipient_id, tenantId]
            );
            if (recipientCheck.rows.length === 0) {
                return res.status(404).json({ error: 'Recipient not found in workspace.' });
            }

            if (trip_id) {
                const tripCheck = await pool.query(
                    `SELECT id FROM trips WHERE id = $1 AND tenant_id = $2`,
                    [trip_id, tenantId]
                );
                if (tripCheck.rows.length === 0) {
                    return res.status(404).json({ error: 'Trip not found in workspace.' });
                }
            }

            const trimmedMessage = message.trim();
            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'CLIENT_ROLE_MESSAGE_SENT',
                entityType: 'client_message',
                entityId: trip_id || recipient_id,
                reason: `Message to ${target_role}`,
                payload: { target_role, recipient_id, trip_id: trip_id || null, message: trimmedMessage }
            });

            res.status(201).json({
                status: 'Sent',
                target_role,
                recipient_id,
                trip_id: trip_id || null,
                message: trimmedMessage
            });
        } catch (err) {
            next(err);
        }
    }
);

router.get(
    '/middleman/workspace',
    requireAnyDomainRole('Middleman', 'Admin', 'Auditor'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const isPrivileged = actorRoles.includes('Admin') || actorRoles.includes('Auditor');
            const params = isPrivileged ? [tenantId] : [tenantId, req.user.id];
            const mmFilter = isPrivileged ? '' : 'AND middleman_id = $2';

            const [linksRes, tripsRes, apiReqRes] = await Promise.all([
                pool.query(
                    `SELECT id, partner_company_name, is_difan_authorized, partner_forwarded_link,
                            can_view_tracking, can_share_qr, can_sync_accounting, hide_margins_and_costs, status
                     FROM middleman_partner_links
                     WHERE tenant_id = $1 ${mmFilter}
                     ORDER BY id DESC`,
                    params
                ),
                pool.query(
                    `SELECT t.id, t.tracking_code, tr.plate_number AS truck_registration,
                            t.current_location, t.eta_timestamp, t.delay_status, t.delay_reason,
                            t.gps_status, t.last_gps_ping, t.status
                     FROM trips t
                     LEFT JOIN trucks tr ON tr.id = t.truck_id AND tr.tenant_id = t.tenant_id
                     WHERE t.tenant_id = $1 ${isPrivileged ? '' : 'AND t.middleman_id = $2'}
                     ORDER BY t.id DESC`,
                    params
                ),
                pool.query(
                    `SELECT id, provider_name, endpoint_url, status, reviewed_at, created_at
                     FROM external_tracking_api_requests
                     WHERE tenant_id = $1 ${mmFilter}
                     ORDER BY id DESC`,
                    params
                )
            ]);

            res.json(stripRestrictedFinanceFields({
                partner_links: linksRes.rows,
                sourced_trips: tripsRes.rows,
                tracking_api_requests: apiReqRes.rows
            }, actorRoles));
        } catch (err) {
            next(err);
        }
    }
);

router.post(
    '/middleman/trips/:tripId/share-link',
    requireAnyDomainRole('Middleman', 'Admin'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { tripId } = req.params;
            const { partner_link_id } = req.body || {};

            if (!partner_link_id) {
                return res.status(400).json({ error: 'partner_link_id is required.' });
            }

            const tripCheck = await pool.query(
                `SELECT id FROM trips WHERE id = $1 AND tenant_id = $2`,
                [tripId, tenantId]
            );
            if (tripCheck.rows.length === 0) {
                return res.status(404).json({ error: 'Trip not found in workspace.' });
            }

            const linkRes = await pool.query(
                `SELECT * FROM middleman_partner_links
                 WHERE id = $1 AND tenant_id = $2`,
                [partner_link_id, tenantId]
            );

            if (linkRes.rows.length === 0) {
                return res.status(404).json({ error: 'Partner link record not found.' });
            }

            const link = linkRes.rows[0];
            if (!actorRoles.includes('Admin') && link.middleman_id && link.middleman_id !== req.user.id) {
                return res.status(403).json({ error: 'You do not own this partner link record.' });
            }
            if (!link.is_difan_authorized && !link.partner_forwarded_link) {
                return res.status(403).json({
                    error: 'Cannot generate a tracking link unless forwarded by the transport partner or authorized for Difan QR sharing.'
                });
            }

            const shareToken = crypto.randomBytes(12).toString('hex');
            const shareUrl = link.is_difan_authorized
                ? `/api/portal/client/fleet?qr_share_token=${shareToken}&trip_id=${tripId}`
                : link.partner_forwarded_link;

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'MIDDLEMAN_TRACKING_LINK_SHARED',
                entityType: 'trip',
                entityId: tripId,
                reason: link.is_difan_authorized ? 'Difan authorized QR share' : 'Partner-forwarded link shared',
                payload: { partner_link_id, hide_margins_and_costs: true }
            });

            res.json({
                trip_id: Number(tripId),
                partner_company_name: link.partner_company_name,
                share_url: shareUrl,
                hide_margins_and_costs: true
            });
        } catch (err) {
            next(err);
        }
    }
);

router.post(
    '/middleman/tracking-api-requests',
    requireAnyDomainRole('Middleman', 'Admin'),
    async (req, res, next) => {
        try {
            const tenantId = resolveTenant(req);
            const actorRoles = resolveRoles(req);
            const { partner_link_id, provider_name, endpoint_url, auth_config_ref, mapped_identifiers } = req.body || {};

            if (!provider_name || !endpoint_url) {
                return res.status(400).json({ error: 'provider_name and endpoint_url are required.' });
            }

            if (partner_link_id) {
                const linkCheck = await pool.query(
                    `SELECT id FROM middleman_partner_links WHERE id = $1 AND tenant_id = $2`,
                    [partner_link_id, tenantId]
                );
                if (linkCheck.rows.length === 0) {
                    return res.status(404).json({ error: 'Partner link not found in workspace.' });
                }
            }

            const inserted = await pool.query(
                `INSERT INTO external_tracking_api_requests
                 (tenant_id, middleman_id, partner_link_id, provider_name, endpoint_url, auth_config_ref, mapped_identifiers, status)
                 VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'PendingBackendReview')
                 RETURNING *`,
                [
                    tenantId,
                    req.user.id,
                    partner_link_id || null,
                    provider_name,
                    endpoint_url,
                    auth_config_ref || null,
                    JSON.stringify(Array.isArray(mapped_identifiers) ? mapped_identifiers : [])
                ]
            );

            await writeAuditLog(pool, {
                tenantId,
                actorId: req.user?.id || null,
                actorRoles,
                action: 'EXTERNAL_TRACKING_API_REQUESTED',
                entityType: 'external_tracking_api_requests',
                entityId: inserted.rows[0].id,
                reason: 'Frontend request queued for backend execution',
                payload: { provider_name, partner_link_id: partner_link_id || null }
            });

            res.status(201).json({
                request: inserted.rows[0],
                execution_mode: 'BackendEnforcedOnly'
            });
        } catch (err) {
            next(err);
        }
    }
);

module.exports = router;