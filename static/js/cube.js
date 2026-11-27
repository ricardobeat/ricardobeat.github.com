/* Squishy cube for the home page.
   A 4x4x4 particle lattice solved with XPBD (small steps: many substeps, one iteration each).
   It lives inside one pane: the pane's rectangle, extruded into a perspective frustum, is its box.
   Bang it around and it stays put; squeeze it slowly against a wall that has a pane behind it
   and it pops through. Bang it too often and it tears into smaller blocks, which fly back
   together and heal once left alone. */
(function () {
"use strict";

var N = 4;                       // particles per edge

var P = {
	sub: 12,                     // substeps per frame
	g: 2400,                     // gravity, px/s²
	aEdge: 2.5e-4,               // compliance of lattice edges (inverse stiffness)
	aDiag: 5e-4,                 // compliance of face and body diagonals
	aVol: 0,                     // compliance of the tetrahedron volumes: 0 = incompressible
	damp: 2.0,                   // velocity damping, 1/s
	bounce: 0.35,                // restitution against the walls
	friction: 0.03,              // tangential velocity lost per substep while touching a wall
	aDrag: 1e-4,                 // compliance of the pointer grip
	maxPull: 0.2,                // the grip's pull distance is capped (× size), which caps its force
	aFloat: 6e-4,                // compliance of the idle spin
	// tearing: joints wear out under fast deformation while the piece touches a wall
	rateSafe: 8,                 // strain rate (1/s) a joint takes without harm
	wearRate: 1 / 350,           // damage per unit of excess strain rate per second, summed over a joint's links
	soften: 4,                   // a joint's links get (1 + soften × damage) times more compliant as it wears
	fallGain: 65                 // landing on the floor without being held wears this many times faster
};

// ---- soft body ----

/* The body is one or more blocks: boxes of the N×N×N lattice, given by their lowest and highest
   lattice coordinates (inclusive). A whole cube is one block; tearing it splits a block in two along
   a lattice plane, and the particles on that plane are duplicated so each half keeps its own face.
   Blocks share nothing but the pairwise push that keeps them from passing through each other. */
function Jelly(size, blocks) {
	blocks = blocks || [{ lo: [0, 0, 0], hi: [N - 1, N - 1, N - 1] }];
	var n = 0, i, j, k, a, b, c, d, B;
	for (B = 0; B < blocks.length; B++) {
		d = blocks[B].d = [0, 1, 2].map(function (e) { return blocks[B].hi[e] - blocks[B].lo[e] + 1; });
		blocks[B].start = n; blocks[B].count = d[0] * d[1] * d[2]; n += blocks[B].count;
	}
	this.size = size;
	this.n = n;
	this.blocks = blocks;
	this.x = new Float64Array(3 * n);    // positions
	this.p = new Float64Array(3 * n);    // positions at substep start
	this.v = new Float64Array(3 * n);
	this.v0 = new Float64Array(3 * n);   // velocity at substep start (for restitution)
	this.rest = new Float64Array(3 * n); // rest shape, centred on the origin (pieces keep their place in the whole cube)
	this.contact = new Uint8Array(n);    // walls touched during the last step: 1 left 2 right 4 top 8 bottom
	this.hit = new Uint8Array(n);        // particles that struck a wall hard (not just resting on it) during the last step
	this.blk = new Int32Array(n);        // block of each particle
	this.lat = new Int32Array(3 * n);    // lattice coordinates of each particle

	var ca = [], cb = [], cr = [], cc = [], planes = [], cpl = [], quads = [], qrim = [], qblock = [], faces = [], tets = [];
	// corner bits: 1 = +x, 2 = +y, 4 = +z. Every lattice cell is split into 6 tetrahedra around its main
	// diagonal (corner 0 to 7), the same everywhere so neighbours share faces. Keeping each one's signed
	// volume makes the jelly incompressible and stops it turning inside out.
	var TETS = [[0, 1, 3, 7], [0, 3, 2, 7], [0, 2, 6, 7], [0, 6, 4, 7], [0, 4, 5, 7], [0, 5, 1, 7]];
	for (B = 0; B < blocks.length; B++) {
		var bl = blocks[B], lo = bl.lo; d = bl.d;
		var id = function (i, j, k) { return bl.start + i + d[0] * (j + d[1] * k); };
		for (k = 0; k < d[2]; k++) for (j = 0; j < d[1]; j++) for (i = 0; i < d[0]; i++) {
			var p0 = id(i, j, k), g = [lo[0] + i, lo[1] + j, lo[2] + k];
			this.blk[p0] = B;
			for (a = 0; a < 3; a++) { this.lat[3 * p0 + a] = g[a]; this.rest[3 * p0 + a] = (g[a] / (N - 1) - 0.5) * size; }
		}

		// joints: the lattice planes a block can tear along, the layers strictly inside it
		var pid = {};
		for (a = 0; a < 3; a++) for (var L = lo[a] + 1; L < bl.hi[a]; L++) { pid[a + "," + L] = planes.length; planes.push({ block: B, ax: a, L: L, dmg: 0 }); }

		// distance constraints to the 26 neighbours (each pair once): edges, face and body diagonals
		for (k = 0; k < d[2]; k++) for (j = 0; j < d[1]; j++) for (i = 0; i < d[0]; i++)
		for (c = -1; c <= 1; c++) for (b = -1; b <= 1; b++) for (a = -1; a <= 1; a++) {
			if (!(a > 0 || (a === 0 && (b > 0 || (b === 0 && c > 0))))) continue;
			var i2 = i + a, j2 = j + b, k2 = k + c;
			if (i2 < 0 || j2 < 0 || k2 < 0 || i2 >= d[0] || j2 >= d[1] || k2 >= d[2]) continue;
			ca.push(id(i, j, k)); cb.push(id(i2, j2, k2));
			cr.push(Math.sqrt(a * a + b * b + c * c) * size / (N - 1));
			cc.push(Math.abs(a) + Math.abs(b) + Math.abs(c) === 1 ? P.aEdge : P.aDiag);
			// the joints this link holds together: along each axis it crosses, the layers at both its ends
			var hold = [], g1 = [lo[0] + i, lo[1] + j, lo[2] + k], st = [a, b, c];
			for (var e = 0; e < 3; e++) if (st[e]) {
				var m = Math.min(g1[e], g1[e] + st[e]);
				if (pid[e + "," + m] !== undefined) hold.push(pid[e + "," + m]);
				if (pid[e + "," + (m + 1)] !== undefined) hold.push(pid[e + "," + (m + 1)]);
			}
			cpl.push(hold);
		}

		// surface quads, counter-clockwise seen from outside, each with a mask of its edges (bit e: the edge
		// from corner e to e + 1) that lie on the rim of its face, where the piece's outline is drawn
		for (var ax = 0; ax < 3; ax++) for (var side = 0; side < 2; side++) {
			var u = (ax + 1) % 3, w = (ax + 2) % 3, s = side * (d[ax] - 1), du = d[u] - 1, dw = d[w] - 1;
			var at = function (pu, pw) { var q = [0, 0, 0]; q[ax] = s; q[u] = pu; q[w] = pw; return id(q[0], q[1], q[2]); };
			var face = { quads: [], block: B };
			for (a = 0; a < du; a++) for (b = 0; b < dw; b++) {
				var q4 = [at(a, b), at(a + 1, b), at(a + 1, b + 1), at(a, b + 1)];
				var rim = [b === 0, a + 1 === du, b + 1 === dw, a === 0];   // edges in the order of q4
				if (!side) { q4.reverse(); rim = [rim[2], rim[1], rim[0], rim[3]]; }
				face.quads.push(quads.length / 4);
				qblock.push(B);
				qrim.push(rim[0] | rim[1] << 1 | rim[2] << 2 | rim[3] << 3);
				quads.push.apply(quads, q4);
			}
			faces.push(face);
		}

		for (k = 0; k < d[2] - 1; k++) for (j = 0; j < d[1] - 1; j++) for (i = 0; i < d[0] - 1; i++) {
			var cn = [];
			for (c = 0; c < 8; c++) cn.push(id(i + (c & 1), j + (c >> 1 & 1), k + (c >> 2 & 1)));
			TETS.forEach(function (t) { tets.push(cn[t[0]], cn[t[1]], cn[t[2]], cn[t[3]]); });
		}
	}
	this.ca = Int32Array.from(ca); this.cb = Int32Array.from(cb);
	this.cr = Float64Array.from(cr); this.cc = Float64Array.from(cc);
	this.cc0 = Float64Array.from(cc);   // compliance when undamaged
	this.planes = planes;
	this.cpl = cpl;                      // per link: indices of the joints it holds
	this.len = null;                     // link lengths at the last wear() call
	this.quads = Int32Array.from(quads);
	this.qblock = Int32Array.from(qblock);
	this.qrim = Uint8Array.from(qrim);
	this.faces = faces;
	this.tets = Int32Array.from(tets);
	this.x.set(this.rest);
	this.tv0 = new Float64Array(tets.length / 4);
	for (i = 0; i < this.tv0.length; i++) this.tv0[i] = this.tetVolume(i);
}

// particle of block B at lattice coordinates g
Jelly.prototype.at = function (B, g) {
	var bl = this.blocks[B], lo = bl.lo, d = bl.d;
	return bl.start + (g[0] - lo[0]) + d[0] * ((g[1] - lo[1]) + d[1] * (g[2] - lo[2]));
};

// a copy with block B torn in two along lattice axis ax at layer L (lo < L < hi), carrying over the
// motion; the halves get a small kick apart. old[i] maps each new particle to the one it came from.
Jelly.prototype.split = function (B, ax, L) {
	var src = [], blocks = [];
	this.blocks.forEach(function (bl, b) {
		if (b !== B) { blocks.push({ lo: bl.lo.slice(), hi: bl.hi.slice() }); src.push(b); return; }
		var h1 = bl.hi.slice(), l2 = bl.lo.slice();
		h1[ax] = L; l2[ax] = L;
		blocks.push({ lo: bl.lo.slice(), hi: h1 }, { lo: l2, hi: bl.hi.slice() });
		src.push(b, b);
	});
	var J = new Jelly(this.size, blocks), old = new Int32Array(J.n), i, e;
	for (i = 0; i < J.n; i++) {
		var g = [J.lat[3 * i], J.lat[3 * i + 1], J.lat[3 * i + 2]], o = old[i] = this.at(src[J.blk[i]], g);
		for (e = 0; e < 3; e++) { J.x[3 * i + e] = this.x[3 * o + e]; J.p[3 * i + e] = this.p[3 * o + e]; J.v[3 * i + e] = this.v[3 * o + e]; }
	}
	// push the two halves apart along the line between their centres
	var cA = J.blockCentroid(B), cB = J.blockCentroid(B + 1);
	var dx = cB[0] - cA[0], dy = cB[1] - cA[1], dz = cB[2] - cA[2], dl = Math.hypot(dx, dy, dz) || 1, kick = 90;
	for (i = 0; i < J.n; i++) {
		var sgn = J.blk[i] === B ? -1 : J.blk[i] === B + 1 ? 1 : 0;
		if (!sgn) continue;
		J.v[3 * i] += sgn * kick * dx / dl; J.v[3 * i + 1] += sgn * kick * dy / dl; J.v[3 * i + 2] += sgn * kick * dz / dl;
	}
	// joints keep their wear
	var was = {};
	this.planes.forEach(function (pl) { was[pl.block + "," + pl.ax + "," + pl.L] = pl.dmg; });
	J.planes.forEach(function (pl) { pl.dmg = was[src[pl.block] + "," + pl.ax + "," + pl.L] || 0; });
	J.soften();
	J.old = old;
	return J;
};

// wear the joints where pieces touch a wall by how fast the links there stretch or squash, and
// soften worn joints. held: the piece being dragged, if any. Returns the first joint worn through.
Jelly.prototype.wear = function (dt, held) {
	var x = this.x, ca = this.ca, cb = this.cb, cr = this.cr, nc = ca.length, len = this.len, torn = null, contact = this.contact, hit = this.hit;
	if (!len) { this.len = new Float64Array(nc); len = null; }
	for (var c = 0; c < nc; c++) {
		var a = 3 * ca[c], b = 3 * cb[c];
		var l = Math.sqrt((x[a] - x[b]) * (x[a] - x[b]) + (x[a + 1] - x[b + 1]) * (x[a + 1] - x[b + 1]) + (x[a + 2] - x[b + 2]) * (x[a + 2] - x[b + 2]));
		if (len && (hit[ca[c]] || hit[cb[c]])) {   // only links at a real impact
			var ex = Math.abs(l - len[c]) / cr[c] / dt - P.rateSafe;
			if (ex > 0) {
				var fall = (contact[ca[c]] | contact[cb[c]]) & 8 && this.blk[ca[c]] !== held;
				ex *= P.wearRate * dt * (fall ? P.fallGain : 1);
				for (var h = 0; h < this.cpl[c].length; h++) this.planes[this.cpl[c][h]].dmg += ex;
			}
		}
		this.len[c] = l;
	}
	this.planes.forEach(function (pl) { if (!torn && pl.dmg >= 1) torn = pl; });
	this.soften();
	return torn;
};
Jelly.prototype.soften = function () {
	for (var c = 0; c < this.cc.length; c++) {
		var d = 0, hold = this.cpl[c];
		for (var h = 0; h < hold.length; h++) d = Math.max(d, this.planes[hold[h]].dmg);
		this.cc[c] = this.cc0[c] * (1 + P.soften * Math.min(1, d));
	}
};

Jelly.prototype.blockCentroid = function (B) {
	var bl = this.blocks[B], x = this.x, s = [0, 0, 0];
	for (var i = bl.start; i < bl.start + bl.count; i++) { s[0] += x[3 * i]; s[1] += x[3 * i + 1]; s[2] += x[3 * i + 2]; }
	return [s[0] / bl.count, s[1] / bl.count, s[2] / bl.count];
};

Jelly.prototype.tetVolume = function (t) {
	var x = this.x, T = this.tets, a = 3 * T[4 * t], b = 3 * T[4 * t + 1], c = 3 * T[4 * t + 2], d = 3 * T[4 * t + 3];
	var bx = x[b] - x[a], by = x[b + 1] - x[a + 1], bz = x[b + 2] - x[a + 2];
	var cx = x[c] - x[a], cy = x[c + 1] - x[a + 1], cz = x[c + 2] - x[a + 2];
	var dx = x[d] - x[a], dy = x[d + 1] - x[a + 1], dz = x[d + 2] - x[a + 2];
	return (bx * (cy * dz - cz * dy) + by * (cz * dx - cx * dz) + bz * (cx * dy - cy * dx)) / 6;
};

// how squashed it is, whatever its orientation: mean shortening of the lattice edges. Squashing along
// one axis shortens a third of them (the rest bulge), so ×3 reads roughly as "squashed by this much"
Jelly.prototype.squish = function () {
	var x = this.x, s = 0, n = 0;
	for (var c = 0; c < this.ca.length; c++) {
		if (this.cc0[c] !== P.aEdge) continue;
		var a = 3 * this.ca[c], b = 3 * this.cb[c];
		var l = Math.sqrt((x[a] - x[b]) * (x[a] - x[b]) + (x[a + 1] - x[b + 1]) * (x[a + 1] - x[b + 1]) + (x[a + 2] - x[b + 2]) * (x[a + 2] - x[b + 2]));
		s += Math.max(0, 1 - l / this.cr[c]); n++;
	}
	return 3 * s / n;
};

Jelly.prototype.place = function (cx, cy, cz) {
	for (var i = 0; i < this.x.length; i += 3) {
		this.x[i] = this.rest[i] + cx; this.x[i + 1] = this.rest[i + 1] + cy; this.x[i + 2] = this.rest[i + 2] + cz;
	}
	this.v.fill(0);
};

Jelly.prototype.centroid = function (out) {
	var x = this.x, n = this.n, sx = 0, sy = 0, sz = 0;
	for (var i = 0; i < 3 * n; i += 3) { sx += x[i]; sy += x[i + 1]; sz += x[i + 2]; }
	out[0] = sx / n; out[1] = sy / n; out[2] = sz / n;
	return out;
};

Jelly.prototype.speed = function () {
	var v = this.v, n = this.n, sx = 0, sy = 0, sz = 0;
	for (var i = 0; i < 3 * n; i += 3) { sx += v[i]; sy += v[i + 1]; sz += v[i + 2]; }
	return Math.sqrt(sx * sx + sy * sy + sz * sz) / n;
};

/* env:
     box      { L, T, R, B, vx, vy, F, D }  pane rect, vanishing point, focal distance, depth half-range
     gravity  px/s²
     pin      optional { idx: Int32Array, t: Float64Array (3 per idx), a: Float64Array, cap: px }
              particles pulled toward targets (the pointer grip, or the idle spin) */
Jelly.prototype.step = function (dt, env) {
	var n = this.n, x = this.x, p = this.p, v = this.v, v0 = this.v0;
	var sub = P.sub, h = dt / sub, h2 = h * h, i, s, a, b;
	var ca = this.ca, cb = this.cb, cr = this.cr, cc = this.cc, nc = ca.length;
	var box = env.box, pin = env.pin, grav = env.gravity;
	var damp = Math.exp(-P.damp * h), contact = this.contact;
	contact.fill(0); this.hit.fill(0);
	var torn = this.blocks.length > 1, blk = this.blk, lat = this.lat, R = 0.7 * this.size / (N - 1);

	for (s = 0; s < sub; s++) {
		// predict
		for (i = 0; i < 3 * n; i += 3) {
			v0[i] = v[i]; v0[i + 1] = v[i + 1]; v0[i + 2] = v[i + 2];
			v[i + 1] += grav * h;
			p[i] = x[i]; p[i + 1] = x[i + 1]; p[i + 2] = x[i + 2];
			x[i] += v[i] * h; x[i + 1] += v[i + 1] * h; x[i + 2] += v[i + 2] * h;
		}

		// distance constraints (all particles weigh the same)
		for (var c = 0; c < nc; c++) {
			a = 3 * ca[c]; b = 3 * cb[c];
			var dx = x[a] - x[b], dy = x[a + 1] - x[b + 1], dz = x[a + 2] - x[b + 2];
			var len = Math.sqrt(dx * dx + dy * dy + dz * dz);
			if (len < 1e-9) continue;
			var k = -(len - cr[c]) / (2 + cc[c] / h2) / len;
			dx *= k; dy *= k; dz *= k;
			x[a] += dx; x[a + 1] += dy; x[a + 2] += dz;
			x[b] -= dx; x[b + 1] -= dy; x[b + 2] -= dz;
		}

		// tetrahedron volumes
		var T = this.tets, tv0 = this.tv0, aV = P.aVol / h2;
		for (var t = 0; t < tv0.length; t++) {
			var ia = 3 * T[4 * t], ib = 3 * T[4 * t + 1], ic = 3 * T[4 * t + 2], id = 3 * T[4 * t + 3];
			var bx = x[ib] - x[ia], by = x[ib + 1] - x[ia + 1], bz = x[ib + 2] - x[ia + 2];
			var cx = x[ic] - x[ia], cy = x[ic + 1] - x[ia + 1], cz = x[ic + 2] - x[ia + 2];
			var ex = x[id] - x[ia], ey = x[id + 1] - x[ia + 1], ez = x[id + 2] - x[ia + 2];
			// gradients: ∇b = c×d, ∇c = d×b, ∇d = b×c (over 6), ∇a = -(sum)
			var gbx = cy * ez - cz * ey, gby = cz * ex - cx * ez, gbz = cx * ey - cy * ex;
			var gcx = ey * bz - ez * by, gcy = ez * bx - ex * bz, gcz = ex * by - ey * bx;
			var gdx = by * cz - bz * cy, gdy = bz * cx - bx * cz, gdz = bx * cy - by * cx;
			var gax = -(gbx + gcx + gdx), gay = -(gby + gcy + gdy), gaz = -(gbz + gcz + gdz);
			var C = (bx * gbx + by * gby + bz * gbz) / 6 - tv0[t];
			var sum = (gax * gax + gay * gay + gaz * gaz + gbx * gbx + gby * gby + gbz * gbz +
				gcx * gcx + gcy * gcy + gcz * gcz + gdx * gdx + gdy * gdy + gdz * gdz) / 36;
			if (sum < 1e-12) continue;
			var dl = -C / (sum + aV) / 6;
			x[ia] += dl * gax; x[ia + 1] += dl * gay; x[ia + 2] += dl * gaz;
			x[ib] += dl * gbx; x[ib + 1] += dl * gby; x[ib + 2] += dl * gbz;
			x[ic] += dl * gcx; x[ic + 1] += dl * gcy; x[ic + 2] += dl * gcz;
			x[id] += dl * gdx; x[id + 1] += dl * gdy; x[id + 2] += dl * gdz;
		}

		// pins
		if (pin) {
			var idx = pin.idx, tg = pin.t, pa = pin.a, cap = pin.cap || Infinity;
			for (var m = 0; m < idx.length; m++) {
				a = 3 * idx[m];
				var ex = tg[3 * m] - x[a], ey = tg[3 * m + 1] - x[a + 1], ez = tg[3 * m + 2] - x[a + 2];
				var el = Math.sqrt(ex * ex + ey * ey + ez * ez), f = 1 / (1 + pa[m] / h2);
				if (el > cap) f *= cap / el;   // a far target pulls no harder than one at the cap
				x[a] += ex * f; x[a + 1] += ey * f; x[a + 2] += ez * f;
			}
		}

		// pieces push each other away, so they don't pass through one another. The particles of a
		// torn seam start on top of each other (same lattice spot): those pairs are left alone.
		if (torn) for (i = 0; i < n; i++) for (var j = i + 1; j < n; j++) {
			if (blk[i] === blk[j]) continue;
			a = 3 * i; b = 3 * j;
			if (lat[a] === lat[b] && lat[a + 1] === lat[b + 1] && lat[a + 2] === lat[b + 2]) continue;
			var qx = x[a] - x[b], qy = x[a + 1] - x[b + 1], qz = x[a + 2] - x[b + 2], q2 = qx * qx + qy * qy + qz * qz;
			if (q2 >= R * R || q2 < 1e-12) continue;
			var ql = Math.sqrt(q2), push = 0.3 * (R - ql) / 2 / ql;   // a soft push, spread over substeps, so piles don't jitter
			qx *= push; qy *= push; qz *= push;
			x[a] += qx; x[a + 1] += qy; x[a + 2] += qz;
			x[b] -= qx; x[b + 1] -= qy; x[b + 2] -= qz;
		}

		// walls: the pane rectangle seen through a perspective camera, so the projected cube never
		// leaves the pane. At depth z the walls sit (F - z) / F of the way from the vanishing point.
		for (i = 0; i < n; i++) {
			a = 3 * i;
			var z = x[a + 2];
			if (z < -box.D) x[a + 2] = z = -box.D;
			else if (z > box.D) x[a + 2] = z = box.D;
			var kz = (box.F - z) / box.F;
			var lo = box.vx + (box.L - box.vx) * kz, hi = box.vx + (box.R - box.vx) * kz;
			if (x[a] < lo) { x[a] = lo; contact[i] |= 1; }
			else if (x[a] > hi) { x[a] = hi; contact[i] |= 2; }
			lo = box.vy + (box.T - box.vy) * kz; hi = box.vy + (box.B - box.vy) * kz;
			if (x[a + 1] < lo) { x[a + 1] = lo; contact[i] |= 4; }
			else if (x[a + 1] > hi) { x[a + 1] = hi; contact[i] |= 8; }
		}

		// velocities, with bounce and friction where a wall was hit
		var inv = 1 / h;
		for (i = 0; i < n; i++) {
			a = 3 * i;
			v[a] = (x[a] - p[a]) * inv * damp;
			v[a + 1] = (x[a + 1] - p[a + 1]) * inv * damp;
			v[a + 2] = (x[a + 2] - p[a + 2]) * inv * damp;
			var w = contact[i];
			if (!w) continue;
			if ((w & 3) && bounce(this, v, v0, a, w & 1 ? -1 : 1, 1, 2)) this.hit[i] = 1;
			if ((w & 12) && bounce(this, v, v0, a + 1, w & 4 ? -1 : 1, -1, 1)) this.hit[i] = 1;
		}
	}
};
// o: offset of the normal component; dir: wall direction along it; t1/t2: offsets of the tangential components
function bounce(J, v, v0, o, dir, t1, t2) {
	// > 0: moving into the wall. Only real hits bounce: substeps are so short that the small pushes
	// of a body squeezed against the wall read as fast hits, and bouncing those makes it chatter
	var vn = v0[o] * dir, hard = vn > 250;
	if (hard) v[o] = -dir * vn * P.bounce;
	else if (v[o] * dir > 0) v[o] = 0;
	v[o + t1] *= 1 - P.friction;
	v[o + t2] *= 1 - P.friction;
	return hard;   // a real hit: only these wear the joints (see Jelly.wear)
}

if (typeof document === "undefined") { module.exports = { Jelly: Jelly, P: P, N: N }; return; }

// ---- page ----

var narrow = matchMedia("(max-width: 760px)");   // panes stacked in one scrolling column (see base.css)
var still = matchMedia("(prefers-reduced-motion: reduce)").matches;
var panes = Array.prototype.slice.call(document.querySelectorAll(".quad .q"));
if (!panes.length) return;
var home = panes[0];

var cv = document.createElement("canvas");
cv.className = "jelly";
cv.setAttribute("aria-hidden", "true");
document.body.appendChild(cv);
var ctx = cv.getContext("2d");
var dpr = 1, vw = 0, vh = 0;

var J = null, pane = home, rects = new Map(), F = 2000;
var mode = "float", blend = 1, idle = 0, spin = 0, clock = 0;
var lift = [0, 0, 0];              // where the cube was when it started floating back up
var grip = null, px = 0, py = 0;   // pointer, document coordinates
var lpx = 0, lpy = 0, pspeed = 0;  // pointer speed, px/s
var pressure = 0, strain = 0, cool = 0, wallInfo = null;
// 0..1: how bright the cube glows, following how hard it is pressed against a wall
var glow = 0;
var fx = [];                       // splash effects
var floatPin = null, cen = [0, 0, 0];
var col = {};

function readColours() {
	var cs = getComputedStyle(document.documentElement);
	col.brand = cs.getPropertyValue("--brand-rgb").trim() || "90, 168, 240";
	col.paper = cs.getPropertyValue("--paper").trim() || "#0b1624";
	col.hot = hexRGB(cs.getPropertyValue("--cube-hot").trim() || "#1ab8ff");
	col.brandA = col.brand.split(",").map(Number);
}
function hexRGB(h) {
	h = h.replace("#", "");
	if (h.length === 3) h = h.replace(/./g, "$&$&");
	var v = parseInt(h, 16);
	return [v >> 16 & 255, v >> 8 & 255, v & 255];
}
function rgba(c, a) { return "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + a + ")"; }
function mix(a, b, t) { return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)]; }
// blend in CIELUV, so the brand blue brightens evenly as the cube is pressed
var UN = 0.19784, VN = 0.46834;   // D65 white point u', v'
function toLuv(c) {
	var l = c.map(function (k) { k /= 255; return k <= 0.04045 ? k / 12.92 : Math.pow((k + 0.055) / 1.055, 2.4); });
	var X = 0.4124 * l[0] + 0.3576 * l[1] + 0.1805 * l[2], Y = 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2], Z = 0.0193 * l[0] + 0.1192 * l[1] + 0.9505 * l[2];
	var d = X + 15 * Y + 3 * Z, L = Y > 0.008856 ? 116 * Math.cbrt(Y) - 16 : 903.3 * Y;
	return d ? [L, 13 * L * (4 * X / d - UN), 13 * L * (9 * Y / d - VN)] : [0, 0, 0];
}
function fromLuv(p) {
	var L = p[0];
	if (L <= 0) return [0, 0, 0];
	var Y = L > 8 ? Math.pow((L + 16) / 116, 3) : L / 903.3, up = p[1] / (13 * L) + UN, vp = p[2] / (13 * L) + VN;
	var X = Y * 9 * up / (4 * vp), Z = Y * (12 - 3 * up - 20 * vp) / (4 * vp);
	return [3.2406 * X - 1.5372 * Y - 0.4986 * Z, -0.9689 * X + 1.8758 * Y + 0.0415 * Z, 0.0557 * X - 0.2040 * Y + 1.0570 * Z].map(function (k) {
		k = Math.min(1, Math.max(0, k));
		return Math.round(255 * (k <= 0.0031308 ? 12.92 * k : 1.055 * Math.pow(k, 1 / 2.4) - 0.055));
	});
}
function mixLuv(a, b, t) {
	var p = toLuv(a), q = toLuv(b);
	return fromLuv([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t]);
}

function measure() {
	dpr = Math.min(devicePixelRatio || 1, 2);
	vw = innerWidth; vh = innerHeight;
	cv.width = Math.round(vw * dpr); cv.height = Math.round(vh * dpr);
	// sized in px, not 100vh: on phones 100vh is taller than the visible area while the toolbar shows
	cv.style.width = vw + "px"; cv.style.height = vh + "px";
	var old = J && rects.get(pane);
	panes.forEach(function (q) {
		var r = q.getBoundingClientRect();
		rects.set(q, { L: r.left + scrollX, T: r.top + scrollY, R: r.right + scrollX, B: r.bottom + scrollY });
	});
	// tiny on phones, where it sits in a gutter on the right of the first pane
	var r = rects.get(home), size = narrow.matches ? 31 : Math.round(Math.max(44, Math.min(88, 0.176 * Math.min(r.R - r.L, r.B - r.T))));
	if (J && !(Math.abs(size - J.size) / J.size > 0.25)) {
		// same cube, moved pane: carry it along, at the same relative spot
		var n = rects.get(pane), c = J.centroid([0, 0, 0]);
		var dx = n.L + (c[0] - old.L) / (old.R - old.L) * (n.R - n.L) - c[0];
		var dy = n.T + (c[1] - old.T) / (old.B - old.T) * (n.B - n.T) - c[1];
		for (var k = 0; k < J.x.length; k += 3) { J.x[k] += dx; J.x[k + 1] += dy; J.p[k] += dx; J.p[k + 1] += dy; }
		if (mode === "rise") { lift[0] += dx; lift[1] += dy; }
	}
	if (!J || (!grip && Math.abs(size - J.size) / J.size > 0.25)) {
		J = new Jelly(size);
		pane = home; mode = "float"; blend = 1;
		var c = anchor(); J.place(c[0], c[1], c[2]);
		makeFloatPin(); spinTargets(); J.x.set(floatPin.t);
	}
}

function makeFloatPin() {
	floatPin = { idx: new Int32Array(J.n), t: new Float64Array(3 * J.n), a: new Float64Array(J.n), cap: Infinity };
	for (var i = 0; i < J.n; i++) floatPin.idx[i] = i;
}

function box(q) {
	var r = rects.get(q), m = 1;
	return { L: r.L + m, T: r.T + m, R: r.R - m, B: r.B - m, vx: (r.L + r.R) / 2, vy: (r.T + r.B) / 2, F: F, D: 0.9 * J.size };
}
// resting spot of the idle spin: the middle of the pane, or on phones the middle of the first pane's
// right gutter (4 cells wide, kept free of text in base.css)
function anchor() {
	var r = rects.get(pane), x = narrow.matches && pane === home ? r.R - 40 : (r.L + r.R) / 2;
	return [x, r.T + (r.B - r.T) / 2 + Math.sin(clock * 1.3) * 4, 0];
}
function spinTargets() {
	var c = anchor(), e = blend * blend * (3 - 2 * blend);
	c[0] = lift[0] + (c[0] - lift[0]) * e; c[1] = lift[1] + (c[1] - lift[1]) * e; c[2] = lift[2] + (c[2] - lift[2]) * e;
	if (blend >= 1) c = anchor();
	// spin about the vertical, tipped toward the viewer so the top face shows
	var cy = Math.cos(spin), sy = Math.sin(spin), tx = -0.5, cx = Math.cos(tx), sx = Math.sin(tx);
	var tz = 0.12, cz = Math.cos(tz), sz = Math.sin(tz);
	var r = J.rest, t = floatPin.t, a = P.aFloat / Math.max(blend * blend * blend, 1e-4);
	for (var i = 0; i < J.n; i++) {
		var o = 3 * i, X = r[o], Y = r[o + 1], Z = r[o + 2];
		var x1 = X * cy + Z * sy, z1 = -X * sy + Z * cy;          // Ry
		var y2 = Y * cx - z1 * sx, z2 = Y * sx + z1 * cx;          // Rx
		var x3 = x1 * cz - y2 * sz, y3 = x1 * sz + y2 * cz;        // Rz
		t[o] = c[0] + x3; t[o + 1] = c[1] + y3; t[o + 2] = c[2] + z2;
		floatPin.a[i] = a;
	}
}

// ---- projection and picking ----

var sx = null, sy = null;
function project() {
	var b = box(pane), x = J.x;
	if (!sx || sx.length !== J.n) { sx = new Float64Array(J.n); sy = new Float64Array(J.n); }
	for (var i = 0; i < J.n; i++) {
		var s = b.F / (b.F - x[3 * i + 2]);
		sx[i] = b.vx + (x[3 * i] - b.vx) * s;
		sy[i] = b.vy + (x[3 * i + 1] - b.vy) * s;
	}
}
function area(q, t) {
	var a = q[t], b = q[t + 1], c = q[t + 2], d = q[t + 3];
	return (sx[a] * sy[b] - sx[b] * sy[a]) + (sx[b] * sy[c] - sx[c] * sy[b]) + (sx[c] * sy[d] - sx[d] * sy[c]) + (sx[d] * sy[a] - sx[a] * sy[d]);
}
var visSign = 0;
function visible(q, t) {
	if (!visSign) {   // the +z face (5th) faces the camera at rest: its winding sign means "front"
		var save = J.x.slice(); J.x.set(J.rest);
		var b = box(pane); for (var i = 0; i < J.x.length; i += 3) { J.x[i] += b.vx; J.x[i + 1] += b.vy; }
		project(); visSign = Math.sign(area(J.quads, 4 * J.faces[5].quads[0]));
		J.x.set(save); project();
	}
	return area(q, t) * visSign > 0;
}
function inQuad(q, t, x, y) {
	var s = 0;
	for (var e = 0; e < 4; e++) {
		var a = q[t + e], b = q[t + (e + 1) % 4];
		var c = (sx[b] - sx[a]) * (y - sy[a]) - (sy[b] - sy[a]) * (x - sx[a]);
		if (c === 0) continue;
		if (s && Math.sign(c) !== s) return false;
		s = Math.sign(c);
	}
	return true;
}
// slop: how near a miss still counts (a fingertip is bigger than a tiny cube)
function pick(x, y, slop) {
	project();
	var q = J.quads, hit = false, best = -1, bd = Infinity;
	for (var t = 0; t < q.length; t += 4) {
		if (!visible(q, t)) continue;
		if (inQuad(q, t, x, y)) hit = true;
		for (var e = 0; e < 4; e++) {
			var i = q[t + e], d = (sx[i] - x) * (sx[i] - x) + (sy[i] - y) * (sy[i] - y);
			if (d < bd) { bd = d; best = i; }
		}
	}
	return hit || bd <= (slop || 0) * (slop || 0) ? best : -1;
}

function grab(i) {
	var x = J.x, R = 0.75 * J.size, idx = [], off = [], al = [];
	for (var j = 0; j < J.n; j++) {
		if (J.blk[j] !== J.blk[i]) continue;   // a torn piece comes away on its own
		var dx = x[3 * j] - x[3 * i], dy = x[3 * j + 1] - x[3 * i + 1], dz = x[3 * j + 2] - x[3 * i + 2];
		var d = Math.sqrt(dx * dx + dy * dy + dz * dz);
		if (d > R) continue;
		idx.push(j); off.push(dx, dy, dz);
		al.push(P.aDrag / Math.max(1 - d / R, 0.1));
	}
	grip = { i: i, z: x[3 * i + 2], off: off, pin: { idx: Int32Array.from(idx), t: new Float64Array(off.length), a: Float64Array.from(al), cap: P.maxPull * J.size } };
	mode = "free"; blend = 0; idle = 0;
}
function gripTargets() {
	var b = box(pane), k = (b.F - grip.z) / b.F;
	var wx = b.vx + (px - b.vx) * k, wy = b.vy + (py - b.vy) * k, t = grip.pin.t, o = grip.off;
	for (var m = 0; m < t.length; m += 3) { t[m] = wx + o[m]; t[m + 1] = wy + o[m + 1]; t[m + 2] = grip.z + o[m + 2]; }
}

// ---- squeezing through walls ----

var WALLS = [ { bit: 1, ax: 0, dir: -1 }, { bit: 2, ax: 0, dir: 1 }, { bit: 4, ax: 1, dir: -1 }, { bit: 8, ax: 1, dir: 1 } ];
function paneAt(x, y) {
	for (var i = 0; i < panes.length; i++) {
		var r = rects.get(panes[i]);
		if (panes[i] !== pane && x >= r.L && x < r.R && y >= r.T && y < r.B) return panes[i];
	}
	return null;
}
// which wall the cube is pressed against, how hard (how far the grip lags behind the pointer, into
// the wall, as a fraction of the cube's size), and what pane lies behind it
function pressedWall() {
	var best = null, x = J.x, idx = grip.pin.idx, t = grip.pin.t;
	WALLS.forEach(function (w) {
		var cnt = 0, mx = 0, my = 0;
		for (var i = 0; i < J.n; i++) if (J.contact[i] & w.bit) { cnt++; mx += sx[i]; my += sy[i]; }
		if (cnt < 5 || (best && cnt <= best.cnt)) return;
		var lag = 0;
		for (var m = 0; m < idx.length; m++) lag += (t[3 * m + w.ax] - x[3 * idx[m] + w.ax]) * w.dir;
		mx /= cnt; my /= cnt;
		var r = rects.get(pane), wx = w.ax ? mx : (w.dir < 0 ? r.L : r.R), wy = w.ax ? (w.dir < 0 ? r.T : r.B) : my;
		best = { w: w, cnt: cnt, push: lag / idx.length / J.size, x: wx, y: wy,
			next: paneAt(wx + (w.ax ? 0 : 6 * w.dir), wy + (w.ax ? 6 * w.dir : 0)) };
	});
	return best;
}

function pop(info) {
	var w = info.w, ax = w.ax, next = info.next, r = rects.get(next), x = J.x, p = J.p, v = J.v, i;
	var lo = Infinity, hi = -Infinity;
	for (i = 0; i < J.n; i++) { var c = x[3 * i + ax]; if (c < lo) lo = c; if (c > hi) hi = c; }
	// the new wall face, just inside the next pane
	var wall = w.dir > 0 ? (ax ? r.T : r.L) + 2 : (ax ? r.B : r.R) - 2;
	var shift = w.dir > 0 ? wall - lo : wall - hi;
	// keep it inside the next pane across the wall too
	var ox = 1 - ax, olo = ox ? r.T : r.L, ohi = ox ? r.B : r.R, oc = 0;
	for (i = 0; i < J.n; i++) oc += x[3 * i + ox];
	oc /= J.n;
	var m = 0.6 * J.size, oshift = Math.min(Math.max(oc, olo + m), ohi - m) - oc;
	for (i = 0; i < J.n; i++) {
		var a = 3 * i;
		x[a + ax] += shift; x[a + ox] += oshift;      // still squashed: it springs back out on the other side
		p[a] = x[a]; p[a + 1] = x[a + 1]; p[a + 2] = x[a + 2];
		v[a + ax] = w.dir * (380 + Math.random() * 120);
		v[a + ox] = (Math.random() - 0.5) * 120;
		v[a + 2] = (Math.random() - 0.5) * 60;
	}
	splash(info, wall, oshift);
	pane = next; grip = null; mode = "free"; blend = 0; idle = 0;
	pressure = 0; strain = 0; wallInfo = null;
	document.documentElement.style.cursor = "";
}

function splash(info, wall, oshift) {
	var w = info.w, ax = w.ax, size = J.size, i;
	var x0 = ax ? info.x + oshift : wall, y0 = ax ? wall : info.y + oshift;   // on the new side
	var nx = ax ? 0 : w.dir, ny = ax ? w.dir : 0, base = Math.atan2(ny, nx);
	// droplets bursting out on the new side
	for (i = 0; i < 22; i++) {
		var ang = base + (Math.random() - 0.5) * 2.6, sp = 260 + Math.random() * 700;
		fx.push({ kind: "drop", x: x0, y: y0, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp - 120, r: 2 + Math.random() * 5.5, t: 0, life: 0.5 + Math.random() * 0.5 });
	}
	// comic burst: a ring and speed lines
	fx.push({ kind: "burst", x: x0, y: y0, ang: base, r: size * 0.9, t: 0, life: 0.38 });
}

function stepFx(dt) {
	for (var i = fx.length - 1; i >= 0; i--) {
		var f = fx[i];
		f.t += dt;
		if (f.t >= f.life) { fx.splice(i, 1); continue; }
		if (f.kind === "drop") {
			f.vy += 1800 * dt; f.vx *= Math.exp(-1.5 * dt); f.vy *= Math.exp(-1.5 * dt);
			f.x += f.vx * dt; f.y += f.vy * dt;
		}
	}
}

// ---- drawing ----

var LIGHT = (function () { var l = [-0.35, -0.75, 0.55], m = Math.hypot(l[0], l[1], l[2]); return [l[0] / m, l[1] / m, l[2] / m]; })();
var order = [];
// shading
var BULGE = 0.25;   // how much each face is rounded off
function draw() {
	ctx.setTransform(dpr, 0, 0, dpr, -scrollX * dpr, -scrollY * dpr);
	ctx.clearRect(scrollX, scrollY, vw, vh);
	project();
	var x = J.x, q = J.quads, b = box(pane), r = rects.get(pane), i, t;
	var brand = col.brandA, tint = mixLuv(brand, col.hot, glow);

	// shadow on the pane floor
	J.centroid(cen);
	// each piece is shaded round its own centre; as the pieces gather (outline sinking) that slides to the
	// whole cube's centre, so the shading doesn't jump when they heal into one
	var bc = J.blocks.map(function (bl, B) {
		var c = J.blockCentroid(B);
		for (var e = 0; e < 3; e++) c[e] += (cen[e] - c[e]) * (1 - outline);
		return c;
	});
	var bottom = -Infinity, minx = Infinity, maxx = -Infinity;
	for (i = 0; i < J.n; i++) { if (sy[i] > bottom) bottom = sy[i]; if (sx[i] < minx) minx = sx[i]; if (sx[i] > maxx) maxx = sx[i]; }
	var hgt = Math.max(0, r.B - bottom), fade = Math.max(0, 1 - hgt / (r.B - r.T));
	ctx.fillStyle = rgba(brand, 0.22 * fade * fade);
	ctx.beginPath();
	ctx.ellipse((minx + maxx) / 2, r.B - 3, (maxx - minx) * (0.35 + 0.2 * fade), 3 + 2 * fade, 0, 0, 2 * Math.PI);
	ctx.fill();

	// the wall bowing out while the cube presses into it
	if (wallInfo && wallInfo.next && strain > 0) {
		var w = wallInfo.w, len = J.size * 0.8, bow = (2 + 10 * pressure) * strain * w.dir;
		ctx.strokeStyle = rgba(brand, 0.25 + 0.6 * pressure);
		ctx.lineWidth = 1 + 1.5 * pressure;
		ctx.beginPath();
		if (w.ax) { ctx.moveTo(wallInfo.x - len, wallInfo.y); ctx.quadraticCurveTo(wallInfo.x, wallInfo.y + 2 * bow, wallInfo.x + len, wallInfo.y); }
		else { ctx.moveTo(wallInfo.x, wallInfo.y - len); ctx.quadraticCurveTo(wallInfo.x + 2 * bow, wallInfo.y, wallInfo.x, wallInfo.y + len); }
		ctx.stroke();
	}


	// faces: front-facing quads, far to near
	order.length = 0;
	for (t = 0; t < q.length; t += 4) if (visible(q, t)) order.push(t);
	order.sort(function (a, c) {
		return (x[3 * q[a] + 2] + x[3 * q[a + 2] + 2]) - (x[3 * q[c] + 2] + x[3 * q[c + 2] + 2]);
	});
	ctx.lineJoin = "round";
	ctx.lineCap = "round";
	ctx.lineWidth = 1;
	var rimA = rgba(brand, (0.08 + 0.12 * outline).toFixed(3));   // outlines: 0.2, sinking to the grid's 0.08 (see `outline`)
	order.forEach(function (t) {
		var a = 3 * q[t], c1 = 3 * q[t + 1], c2 = 3 * q[t + 2], c3 = 3 * q[t + 3], cen = bc[J.qblock[t / 4]];
		// normal from the diagonals
		var ux = x[c2] - x[a], uy = x[c2 + 1] - x[a + 1], uz = x[c2 + 2] - x[a + 2];
		var vx = x[c3] - x[c1], vy = x[c3 + 1] - x[c1 + 1], vz = x[c3 + 2] - x[c1 + 2];
		var nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, nl = Math.hypot(nx, ny, nz) || 1;
		// bulge: lean the normal toward the direction from the piece's centre to this quad, so a face
		// reads as slightly rounded and a highlight slides across it as it turns toward the light
		var mx = (x[a] + x[c1] + x[c2] + x[c3]) / 4 - cen[0], my = (x[a + 1] + x[c1 + 1] + x[c2 + 1] + x[c3 + 1]) / 4 - cen[1], mz = (x[a + 2] + x[c1 + 2] + x[c2 + 2] + x[c3 + 2]) / 4 - cen[2], ml = Math.hypot(mx, my, mz) || 1;
		if (mx * nx + my * ny + mz * nz < 0) ml = -ml;   // keep the lean on the same side as the face normal
		nx = nx / nl + BULGE * mx / ml; ny = ny / nl + BULGE * my / ml; nz = nz / nl + BULGE * mz / ml; nl = Math.hypot(nx, ny, nz);
		var ndl = (nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]) / nl, lum = Math.max(0, ndl);
		// sheen: half-vector between the light and the viewer, who sits on whichever side of z this visible face points to
		var hx = LIGHT[0], hy = LIGHT[1], hz = LIGHT[2] + (nz < 0 ? -1 : 1), hl = Math.hypot(hx, hy, hz);
		var gleam = Math.pow(Math.max(0, (nx * hx + ny * hy + nz * hz) / (nl * hl)), 40) * 0.25;   // specular sheen
		ctx.beginPath();
		ctx.moveTo(sx[q[t]], sy[q[t]]);
		for (var e = 1; e < 4; e++) ctx.lineTo(sx[q[t + e]], sy[q[t + e]]);
		ctx.closePath();
		ctx.fillStyle = col.paper;
		ctx.fill();
		ctx.fillStyle = rgba(tint, Math.min(1, 0.1 + 0.55 * lum + glow * (0.2 + 0.2 * lum)).toFixed(3));   // pressed: more opaque, so the glow reads on dark paper
		ctx.fill();
		if (gleam > 0.01) { ctx.fillStyle = "rgba(255, 255, 255, " + gleam.toFixed(3) + ")"; ctx.fill(); }
		ctx.strokeStyle = rgba(brand, 0.08);
		ctx.stroke();
		// the piece's outline, drawn with its quad so that whatever lies in front covers it
		var rim = J.qrim[t / 4];
		if (rim) {
			ctx.strokeStyle = rimA;
			ctx.beginPath();
			for (e = 0; e < 4; e++) if (rim >> e & 1) {
				ctx.moveTo(sx[q[t + e]], sy[q[t + e]]);
				ctx.lineTo(sx[q[t + (e + 1) % 4]], sy[q[t + (e + 1) % 4]]);
			}
			ctx.stroke();
		}
	});

	fx.forEach(function (f) { if (f.kind === "drop") drawDrop(f); else if (f.kind === "burst") drawBurst(f); });
}

function drawDrop(f) {
	var k = f.t / f.life, sp = Math.hypot(f.vx, f.vy), r = f.r * (1 - k * k);
	ctx.save();
	ctx.translate(f.x, f.y);
	ctx.rotate(Math.atan2(f.vy, f.vx));
	ctx.fillStyle = rgba(col.brandA, 0.9);
	ctx.beginPath();
	ctx.ellipse(0, 0, r * (1 + sp / 700), r, 0, 0, 2 * Math.PI);
	ctx.fill();
	ctx.restore();
}
function drawBurst(f) {
	var k = f.t / f.life, e = 1 - (1 - k) * (1 - k);
	ctx.strokeStyle = rgba(col.brandA, (1 - k).toFixed(3));
	ctx.lineCap = "round";
	ctx.lineWidth = 3 * (1 - k) + 1;
	ctx.beginPath();
	ctx.arc(f.x, f.y, f.r * 0.25 + f.r * 0.6 * e, f.ang - 1.3, f.ang + 1.3);
	ctx.stroke();
	for (var i = -3; i <= 3; i++) {
		var a = f.ang + i * 0.36, r0 = f.r * (0.45 + 0.6 * e), r1 = r0 + f.r * 0.35 * (1 - k);
		ctx.beginPath();
		ctx.moveTo(f.x + Math.cos(a) * r0, f.y + Math.sin(a) * r0);
		ctx.lineTo(f.x + Math.cos(a) * r1, f.y + Math.sin(a) * r1);
		ctx.stroke();
	}
}

// ---- loop ----

var last = 0;
function frame(now) {
	requestAnimationFrame(frame);
	if (!vw) measure();
	var dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60;
	last = now;
	clock += dt;
	cool = Math.max(0, cool - dt);

	var pin = null, gravity = P.g;
	if (grip) { gripTargets(); pin = grip.pin; }
	else if (mode !== "free") {
		if (!still) spin += dt * 0.6;
		if (mode === "rise") { blend = Math.min(1, blend + dt / 1.6); if (blend >= 1) mode = "float"; }
		spinTargets(); pin = floatPin; gravity *= 1 - blend;
	}
	J.step(dt, { box: box(pane), gravity: gravity, pin: pin });
	project();
	wear(dt);

	var speed = J.speed();
	pspeed += (Math.hypot(px - lpx, py - lpy) / dt - pspeed) * Math.min(1, dt * 10);
	lpx = px; lpy = py;
	if (grip) {
		// a wall gives way only to a careful squeeze: pressed in firmly but not shoved, held still,
		// with a pane behind it. Banging into it resets the count.
		wallInfo = pressedWall();
		var target = wallInfo ? Math.min(1, J.squish() / 0.15) : 0;
		strain += (target - strain) * Math.min(1, dt * 12);
		if (speed > 450) { pressure = 0; cool = 0.8; }   // flung around: a bang, not a squeeze
		var ok = wallInfo && wallInfo.next && !cool && J.blocks.length === 1 && wallInfo.push > 0.2 && wallInfo.push * J.size < Math.max(J.size, 60) && speed < 180 && pspeed < 320;
		pressure = Math.max(0, Math.min(1, pressure + (ok ? dt / 0.5 : -dt * 1.5)));
		if (pressure >= 1) pop(wallInfo);
	} else {
		strain *= Math.exp(-dt * 8); pressure = 0;
		if (mode === "free") {
			idle = speed < 25 ? idle + dt : 0;
			if (idle > 4) { mode = "rise"; blend = 0; J.centroid(lift); }
		}
	}
	glow += (Math.min(1, strain + pressure) - glow) * Math.min(1, dt * 12);
	stepFx(dt);
	draw();
}

// ---- tearing ----

// Every joint (a lattice plane inside a piece) wears out on its own as hits shake it (see
// Jelly.wear), getting softer as it goes, and tears once worn through: hard knocks and falls
// gradually break the cube into smaller blocks, up to MAX_PIECES. Left alone, the pieces float back
// up, slot together, and once they've held their place for a moment it heals into one cube again.
var MAX_PIECES = 12, healed = 0, tearCool = 0;   // tearCool: neighbouring joints wear out together; stagger their tears
// 0..1 strength of the piece outlines. While the pieces fly back together it sinks to the grid lines'
// strength (the cuts run along grid lines, so the seams vanish into the grid), and comes back after
// the cube heals.
var outline = 1;
function wear(dt) {
	var worn = J.wear(dt, grip ? J.blk[grip.i] : -1);
	tearCool = Math.max(0, tearCool - dt);
	if (worn && !tearCool && J.blocks.length < MAX_PIECES) { tear(worn); tearCool = 0.4; }
	outline += ((J.blocks.length > 1 && mode !== "free" ? 0 : 1) - outline) * Math.min(1, dt * 4);
	if (J.blocks.length > 1 && mode === "float" && blend >= 1) {
		healed += dt;
		if (healed > 0.8) heal();
	} else healed = 0;
}
function tear(joint) {
	var c = J.blockCentroid(joint.block), gi = grip ? grip.i : -1;
	J = J.split(joint.block, joint.ax, joint.L);
	makeFloatPin();
	if (gi >= 0) {   // keep holding the piece under the pointer
		for (var i = 0; i < J.n; i++) if (J.old[i] === gi) { var z = grip.z; grab(i); grip.z = z; break; }
	}
	crumbs(c);
}
function heal() {
	// the whole cube picks up where the pieces are and how they move, so it doesn't snap: particles
	// duplicated along a seam merge at their average
	var old = J, H = new Jelly(old.size), cnt = new Float64Array(H.n), i, a, e;
	H.x.fill(0); H.v.fill(0);
	for (i = 0; i < old.n; i++) {
		var l = old.lat, k = l[3 * i] + N * (l[3 * i + 1] + N * l[3 * i + 2]);
		cnt[k]++;
		for (e = 0; e < 3; e++) { H.x[3 * k + e] += old.x[3 * i + e]; H.v[3 * k + e] += old.v[3 * i + e]; }
	}
	for (i = 0; i < H.n; i++) for (e = 0; e < 3; e++) { a = 3 * i + e; H.x[a] /= cnt[i]; H.v[a] /= cnt[i]; }
	H.p.set(H.x);
	J = H;
	makeFloatPin(); spinTargets();
	healed = 0;
}
// a little spray where it tore
function crumbs(c) {
	var b = box(pane), s = b.F / (b.F - c[2]), x0 = b.vx + (c[0] - b.vx) * s, y0 = b.vy + (c[1] - b.vy) * s;
	for (var i = 0; i < 4; i++) {
		var ang = Math.random() * 2 * Math.PI, sp = 60 + Math.random() * 120;
		fx.push({ kind: "drop", x: x0, y: y0, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp - 90, r: 0.8 + Math.random() * 1.2, t: 0, life: 0.3 + Math.random() * 0.3 });
	}
}

// ---- input ----

var suppress = false;
addEventListener("pointerdown", function (e) {
	if (!J || e.button !== 0) return;
	px = e.clientX + scrollX; py = e.clientY + scrollY;
	var i = pick(px, py, e.pointerType === "touch" ? 16 : 0);
	if (i < 0) return;
	e.preventDefault();
	grab(i);
	suppress = true;
	document.documentElement.style.cursor = "grabbing";
	document.body.style.userSelect = "none";
	try { document.documentElement.setPointerCapture(e.pointerId); } catch (_) {}
});
addEventListener("pointermove", function (e) {
	if (!J) return;
	px = e.clientX + scrollX; py = e.clientY + scrollY;
	if (!grip) document.documentElement.style.cursor = pick(px, py) >= 0 ? "grab" : "";
}, { passive: true });
function release() {
	if (!suppress) return;   // no drag in progress (the grip itself may already be gone: it popped)
	grip = null;
	document.documentElement.style.cursor = "";
	document.body.style.userSelect = "";
	setTimeout(function () { suppress = false; }, 0);
}
addEventListener("pointerup", release);
addEventListener("pointercancel", release);
// a drag that ends over a link must not follow it
addEventListener("click", function (e) { if (suppress) { e.preventDefault(); e.stopPropagation(); suppress = false; } }, true);
// touch: keep the page from scrolling when the gesture starts on the cube, and while dragging it
addEventListener("touchstart", function (e) {
	if (!J) return;
	var t = e.touches[0];
	if (pick(t.clientX + scrollX, t.clientY + scrollY, 16) >= 0) e.preventDefault();
}, { passive: false });
addEventListener("touchmove", function (e) { if (suppress) e.preventDefault(); }, { passive: false });

addEventListener("resize", measure);
new MutationObserver(readColours).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", readColours);

readColours();
if (document.fonts && document.fonts.ready) document.fonts.ready.then(measure);
requestAnimationFrame(frame);
})();
