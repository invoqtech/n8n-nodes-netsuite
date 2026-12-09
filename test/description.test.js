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
