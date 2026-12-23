import type {
	IDataObject,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	IPollFunctions,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import {
	applyWatermark,
	buildBaselineQuery,
	buildDeletedBaselineQuery,
	buildDeletedRecordQuery,
	buildSuiteTalkBaseUrl,
	buildTriggerQuery,
	collectTriggerRows,
	concurrencyLimitFor,
	DEFAULT_MAX_RETRIES,
	DEFAULT_SETTLE_SECONDS,
	DEFAULT_UPDATED_GRACE_SECONDS,
	assertIdentifier,
	triggerStateKey,
	usableTriggerState,
	EPOCH_WATERMARK,
	netSuiteRequest,
	parseNetSuiteError,
	recordTypeProperty,
	resolveTriggerSource,
	searchRecordTypes,
	shiftTimestamp,
	type TriggerState,
	WM_COLUMN,
	type TriggerCursor,
} from './utils';

export class NetSuiteTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'NetSuite Trigger',
		name: 'netSuiteTrigger',
		icon: { light: 'file:netsuite.svg', dark: 'file:netsuite.svg' },
		group: ['trigger'],
		version: [1, 2],
		defaultVersion: 2,
		polling: true,
		subtitle:
			'={{$parameter["event"] + " on " + ($parameter["recordType"].value || $parameter["recordType"])}}',
		description: 'Starts the workflow when NetSuite records are created, updated or deleted',
		defaults: {
			name: 'NetSuite Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'netSuiteInvoqApi',
				required: true,
			},
		],
		codex: {
			categories: ['Finance & Accounting'],
			subcategories: {
				'Finance & Accounting': ['ERP'],
			},
			alias: ['oracle', 'erp', 'netsuite', 'polling'],
		},
		hints: [
			{
				message:
					'Tip: The trigger polls at the interval set below, so changes arrive with up to one interval of delay. Each poll is one SuiteQL query and counts toward the account\'s concurrency limit.',
				type: 'info' as const,
				location: 'ndv' as const,
				whenToDisplay: 'beforeExecution' as const,
			},
		],
		properties: [
			recordTypeProperty('The type of record to monitor. Pick from the list or type its ID.'),
			{
				displayName: 'Event',
				name: 'event',
				type: 'options',
				options: [
					{
						name: 'Record Created',
						value: 'created',
						description: 'Trigger when a new record is created',
					},
					{
						name: 'Record Updated',
						value: 'updated',
						description:
							'Trigger when an existing record is modified after it was created (version 2 also catches records created and then edited between two polls)',
					},
					{
						name: 'Record Created or Updated',
						value: 'createdOrUpdated',
						description: 'Trigger when a record is created or modified',
					},
				],
				default: 'createdOrUpdated',
				description: 'The event type to listen for',
				required: true,
				displayOptions: { show: { '@version': [1] } },
			},
			{
				displayName: 'Event',
				name: 'event',
				type: 'options',
				options: [
					{
						name: 'Record Created',
						value: 'created',
						description: 'Trigger when a new record is created',
					},
					{
						name: 'Record Deleted',
						value: 'deleted',
						description:
							"Trigger when a record of this type is deleted (reads the SuiteQL deletedrecord table; output has the deleted record's ID, type and name, not its fields)",
					},
					{
						name: 'Record Updated',
						value: 'updated',
						description:
							'Trigger when an existing record is modified after it was created (version 2 also catches records created and then edited between two polls)',
					},
					{
						name: 'Record Created or Updated',
						value: 'createdOrUpdated',
						description: 'Trigger when a record is created or modified',
					},
				],
				default: 'createdOrUpdated',
				description: 'The event type to listen for',
				required: true,
				displayOptions: { show: { '@version': [{ _cnd: { gte: 2 } }] } },
			},
			{
				displayName: 'Return Fields',
				name: 'returnFields',
				type: 'string',
				default: '*',
				description:
					'Comma-separated list of fields to return (e.g., "ID,companyname,email"). Use * for all fields.',
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { '@version': [1] } },
				options: [
					{
						displayName: 'Date Field (Created)',
						name: 'dateCreatedField',
						type: 'string',
						default: 'datecreated',
						description:
							'The SuiteQL field name for record creation date. Override for custom records that use a different field.',
					},
					{
						displayName: 'Date Field (Modified)',
						name: 'dateModifiedField',
						type: 'string',
						default: 'lastmodifieddate',
						description:
							'The SuiteQL field name for last modified date. Override for custom records that use a different field.',
					},
					{
						displayName: 'Additional Filters',
						name: 'additionalFilters',
						type: 'string',
						default: '',
						placeholder: 'AND subsidiary = 1',
						description:
							'Additional SuiteQL WHERE clause fragment to narrow the polling scope (e.g., "AND subsidiary = 1")',
					},
					{
						displayName: 'Manual Test Lookback (Hours)',
						name: 'lookbackHours',
						type: 'number',
						default: 24,
						description:
							'When testing manually, how many hours before the most recent change in NetSuite to start from. Does not affect production polling.',
						typeOptions: {
							minValue: 1,
						},
					},
				],
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: { show: { '@version': [{ _cnd: { gte: 2 } }] } },
				options: [
					{
						displayName: 'Additional Filters',
						name: 'additionalFilters',
						type: 'string',
						default: '',
						placeholder: 'AND subsidiary = 1',
						description:
							'Additional SuiteQL WHERE clause fragment to narrow the polling scope (e.g., "AND subsidiary = 1")',
					},
					{
						displayName: 'Date Field (Created)',
						name: 'dateCreatedField',
						type: 'string',
						default: '',
						placeholder: 'datecreated',
						description:
							'The SuiteQL column holding the creation date. Leave empty to use datecreated, or createddate for transaction types.',
					},
					{
						displayName: 'Date Field (Modified)',
						name: 'dateModifiedField',
						type: 'string',
						default: '',
						placeholder: 'lastmodifieddate',
						description:
							'The SuiteQL column holding the last modified date. Leave empty to use lastmodifieddate.',
					},
					{
						displayName: 'Ignore Edits Within (Seconds)',
						name: 'updatedGraceSeconds',
						type: 'number',
						default: DEFAULT_UPDATED_GRACE_SECONDS,
						typeOptions: { minValue: 0, maxValue: 3600 },
						description:
							'For Record Updated: a record counts as updated only when its modified time is more than this many seconds after its created time. NetSuite can save a new record with a modified time a second or more after the created time, so 0 also reports new records as updated.',
					},
					{
						displayName: 'Manual Test Lookback (Hours)',
						name: 'lookbackHours',
						type: 'number',
						default: 24,
						description:
							'When testing manually, how many hours before the most recent change in NetSuite to start from. Does not affect production polling.',
						typeOptions: {
							minValue: 1,
						},
					},
					{
						displayName: 'Max Retries',
						name: 'maxRetries',
						type: 'number',
						default: DEFAULT_MAX_RETRIES,
						typeOptions: { minValue: 0, maxValue: 10 },
						description:
							'How many times to retry a poll that NetSuite rejected for its concurrency limit (HTTP 429) or that failed with 502/503/504 or a network error. 0 disables retries.',
					},
					{
						displayName: 'Settle Time (Seconds)',
						name: 'settleSeconds',
						type: 'number',
						default: DEFAULT_SETTLE_SECONDS,
						typeOptions: { minValue: 0, maxValue: 3600 },
						description:
							'A record is delivered only when its timestamp is at least this many seconds old. NetSuite sets the timestamp when a save starts, but the record becomes visible when the save completes, which can be seconds later. With 0, a record whose save was slow can be missed. Does not apply to manual tests.',
					},
				],
			},
		],
	};

	methods = {
		listSearch: {
			searchRecordTypes,
		},
	};

	async poll(this: IPollFunctions): Promise<INodeExecutionData[][] | null> {
		const webhookData = this.getWorkflowStaticData('node');
		const typeVersion = this.getNode().typeVersion;
		const isV2 = typeVersion >= 2;
		const rawRecordType = this.getNodeParameter('recordType', '', { extractValue: true }) as string;
		let recordType: string;
		try {
			// The record type becomes part of the query text
			recordType = assertIdentifier(rawRecordType, 'Record Type');
		} catch (error) {
			throw new NodeOperationError(this.getNode(), (error as Error).message);
		}
		const event = this.getNodeParameter('event') as string;
		const returnFields = this.getNodeParameter('returnFields', '*') as string;
		const options = this.getNodeParameter('options', {}) as IDataObject;

		const source = resolveTriggerSource(
			recordType,
			{
				createdField: options.dateCreatedField as string | undefined,
				modifiedField: options.dateModifiedField as string | undefined,
			},
			typeVersion,
		);
		const additionalFilters = (options.additionalFilters as string) || '';
		const lookbackHours = (options.lookbackHours as number) || 24;
		const watermarkField = event === 'created' ? source.createdField : source.modifiedField;
		const isDeletedEvent = isV2 && event === 'deleted';

		const credentials = await this.getCredentials('netSuiteInvoqApi');
		const suiteTalkBase = buildSuiteTalkBaseUrl(credentials.accountId as string);
		const isManualRun = this.getMode() === 'manual';

		const maxRetries = isV2
			? ((options.maxRetries as number | undefined) ?? DEFAULT_MAX_RETRIES)
			: DEFAULT_MAX_RETRIES;
		const concurrency = concurrencyLimitFor(credentials);
		const runSuiteQL = async (q: string, limit: number, offset: number) =>
			(await netSuiteRequest.call(
				this,
				{
					method: 'POST',
					url: `${suiteTalkBase}/query/v1/suiteql`,
					qs: { limit, offset },
					body: { q },
					headers: {
						'Content-Type': 'application/json',
						Prefer: 'transient',
					},
				},
				{ idempotent: true, maxRetries, concurrency },
			)) as IDataObject;

		let query = '';
		try {
			// Baseline: the newest timestamp NetSuite already holds for this record type.
			// Taken from NetSuite itself so the n8n server's clock and time zone never matter.
			// State saved by versions before 1.0.0 (lastTimeChecked) is replaced, not replayed.
			// State of another record type, event or date field is not used: new baseline.
			const stateKey = triggerStateKey({
				table: isDeletedEvent ? `deleted:${recordType}` : source.table,
				typeCode: source.typeCode,
				event,
				watermarkField: isDeletedEvent ? 'deleteddate' : watermarkField,
			});
			let state = usableTriggerState(webhookData.trigger as TriggerState | undefined, stateKey);
			if (state) state = { ...state, key: stateKey };
			if (!state) {
				query = isDeletedEvent
					? buildDeletedBaselineQuery(recordType)
					: buildBaselineQuery(source.table, watermarkField, source.typeCode);
				const res = await runSuiteQL(query, 1, 0);
				const items = (res.items as IDataObject[]) || [];
				const latest = (items[0]?.[WM_COLUMN] as string) || EPOCH_WATERMARK;
				if (!isManualRun) {
					webhookData.trigger = { watermark: latest, boundaryIds: [], key: stateKey } as TriggerState;
					delete webhookData.lastTimeChecked;
					return null;
				}
				state = { watermark: shiftTimestamp(latest, -lookbackHours), boundaryIds: [], key: stateKey };
			}

			const from = state.watermark;
			// Manual tests read to the newest row, so a record made a moment ago shows at once
			const settleSeconds =
				isV2 && !isManualRun ? ((options.settleSeconds as number | undefined) ?? DEFAULT_SETTLE_SECONDS) : 0;
			const buildQuery = (after?: TriggerCursor) =>
				isDeletedEvent
					? buildDeletedRecordQuery({
							recordType,
							fields: returnFields,
							additionalFilters,
							watermark: from,
							after,
							settleSeconds,
						})
					: buildTriggerQuery({
							recordType: source.table,
							typeCode: source.typeCode,
							typeVersion,
							event,
							fields: returnFields,
							dateCreatedField: source.createdField,
							dateModifiedField: source.modifiedField,
							additionalFilters,
							watermark: from,
							after,
							settleSeconds,
							updatedGraceSeconds: isV2
								? ((options.updatedGraceSeconds as number | undefined) ?? DEFAULT_UPDATED_GRACE_SECONDS)
								: 0,
						});
			query = buildQuery();
			this.logger.debug(`NetSuite Trigger polling: ${query}`);

			const { rows } = await collectTriggerRows(async (q, limit, offset) => {
				query = q;
				const response = await runSuiteQL(q, limit, offset);
				return { items: (response.items as IDataObject[]) || [], hasMore: Boolean(response.hasMore) };
			}, buildQuery);
			query = buildQuery();

			const { items, next } = applyWatermark(rows, state);
			if (!isManualRun) {
				webhookData.trigger = next;
				delete webhookData.lastTimeChecked;
			}

			this.logger.debug(`NetSuite Trigger found ${items.length} new record(s)`);

			const meta = {
				query,
				event,
				recordType,
				polledFrom: state.watermark,
				watermark: next.watermark,
			};

			if (items.length > 0) {
				if (isV2) return [this.helpers.returnJsonArray(items)];
				return [
					this.helpers.returnJsonArray(items.map((item) => ({ ...item, _triggerMeta: meta }))),
				];
			}

			if (isManualRun) {
				return [
					this.helpers.returnJsonArray([
						{ _triggerMeta: { message: 'No records found matching the query', ...meta } },
					]),
				];
			}
		} catch (error) {
			const errorMessage = parseNetSuiteError(error);
			throw new NodeOperationError(
				this.getNode(),
				`NetSuite Trigger error [query: ${query}]: ${errorMessage}`,
			);
		}

		return null;
	}
}
