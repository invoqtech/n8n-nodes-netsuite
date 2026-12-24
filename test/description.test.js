const test = require('node:test');
const assert = require('node:assert/strict');
const { NetSuite } = require('../dist/nodes/NetSuite/NetSuite.node.js');
const { NetSuiteTrigger } = require('../dist/nodes/NetSuite/NetSuiteTrigger.node.js');

const nodes = [new NetSuite().description, new NetSuiteTrigger().description];

test('both nodes are versioned [1, 2] with default 2', () => {
	for (const d of nodes) {
		assert.deepEqual(d.version, [1, 2], d.name);
		assert.equal(d.defaultVersion, 2, d.name);
	}
});

test('exactly one promotional hint across both nodes, on Restlet before execution', () => {
	const hints = nodes.flatMap((d) => d.hints || []);
	const promo = hints.filter((h) => /invoq/i.test(h.message));
	assert.equal(promo.length, 1);
	assert.equal(promo[0].whenToDisplay, 'beforeExecution');
	assert.match(promo[0].displayCondition, /restlet/);
	assert.equal(hints.length - promo.length, 2, 'two technical tips remain');
});

test('v1-only and v2-only parameters are gated on @version', () => {
	const props = nodes[0].properties;
	const ext = props.find((p) => p.name === 'externalIdField');
	assert.deepEqual(ext.displayOptions.show['@version'], [1]);
	const scriptIds = props.filter((p) => p.name === 'scriptId');
	assert.deepEqual(scriptIds.map((p) => p.type).sort(), ['number', 'string']);
});

// A saved workflow stores parameters by name. A parameter that is removed or
// renamed breaks those workflows without an error. This list can only grow:
// to add a parameter, add its name here; never take one out for an existing
// node version.
const namesOf = (properties, prefix = '') => {
	const out = [];
	for (const p of properties || []) {
		const name = `${prefix}${p.name}`;
		out.push(name);
		for (const o of p.options || []) {
			if (o && Array.isArray(o.values)) out.push(...namesOf(o.values, `${name}.${o.name}.`));
			else if (o && o.type && o.name) out.push(...namesOf([o], `${name}.`));
		}
	}
	return out;
};
const snapshot = require('./parameter-names.json');

test('no parameter of a released node is removed or renamed', () => {
	for (const d of nodes) {
		const now = new Set(namesOf(d.properties));
		const missing = snapshot[d.name].filter((n) => !now.has(n));
		assert.deepEqual(missing, [], `${d.name}: parameters in saved workflows no longer exist`);
		const added = [...now].filter((n) => !snapshot[d.name].includes(n));
		assert.deepEqual(added, [], `${d.name}: add the new parameter names to test/parameter-names.json`);
	}
});

test('no option value of a released resource, operation or event is removed', () => {
	for (const d of nodes) {
		const values = new Set(
			d.properties
				.filter((p) => ['resource', 'operation', 'event'].includes(p.name))
				.flatMap((p) => (p.options || []).map((o) => `${p.name}=${o.value}`)),
		);
		const missing = snapshot[`${d.name}:values`].filter((v) => !values.has(v));
		assert.deepEqual(missing, [], d.name);
	}
});
