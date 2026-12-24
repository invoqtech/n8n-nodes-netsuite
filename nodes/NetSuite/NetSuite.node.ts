import type {
	IDataObject,
	IExecuteFunctions,
	IHttpRequestOptions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { listCertificates, revokeCertificate } from './certificates';
import {
	assertIdentifier,
	describeNetSuiteError,
	assertPathValue,
	extractStatusCode,
	isRepeatableUpsert,
	isUnknownOutcome,
	buildRestletBaseUrl,
	buildSuiteTalkBaseUrl,
	buildTransformPath,
	buildUpsertPath,
	buildWriteQs,
	buildWriteResult,
	collectByKey,
	concurrencyLimitFor,
	collectPages,
	readTotalResults,
	SUITEQL_MAX_ROWS,
	DEFAULT_MAX_RETRIES,
	encodeRecordRef,
	MAX_PAGES,
	NETSUITE_MAX_PAGE_SIZE,
	parseJsonInput,
	netSuiteRequest,
	parseNetSuiteError,
	recordTypeProperty,
	searchRecordTypes,
	shapeSuiteQlRow,
	SUITEQL_TEMPLATES,
	bindSuiteQLParameters,
	type SuiteQLParameterType,
} from './utils';

export class NetSuite implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'NetSuite',
		name: 'netSuite',
		icon: { light: 'file:netsuite.svg', dark: 'file:netsuite.svg' },
		group: ['transform'],
		version: [1, 2],
		defaultVersion: 2,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Interact with NetSuite via REST API, SuiteQL, and Restlets using OAuth 2.0 Client Credentials',
		defaults: {
			name: 'NetSuite',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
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
			alias: ['oracle', 'erp', 'suiteql', 'restlet', 'suitescript', 'netsuite'],
		},
		hints: [
			{
				message:
					'Need a Restlet written or extended? <a href="https://invoqtech.com/?utm_source=n8n&utm_medium=node-hint" target="_blank">InvoQ</a> builds and maintains custom SuiteScript.',
				type: 'info' as const,
				location: 'ndv' as const,
				whenToDisplay: 'beforeExecution' as const,
				displayCondition: '={{ $parameter.resource === "restlet" }}',
			},
			{
				message:
					'Tip: Get Many returns record IDs only unless Fetch Full Records is on. For joins, computed columns or selected fields, the <b>SuiteQL</b> resource is usually faster.',
				type: 'info' as const,
				location: 'ndv' as const,
				whenToDisplay: 'beforeExecution' as const,
				displayCondition: '={{ $parameter.resource === "record" && $parameter.operation === "getAll" }}',
			},
		],
		properties: [
			// ----------------------------------
			//         Resource
			// ----------------------------------
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { '@version': [1] } },
				options: [
					{
						name: 'Record',
						value: 'record',
					},
					{
						name: 'Restlet',
						value: 'restlet',
					},
					{
						name: 'SuiteQL',
						value: 'suiteql',
					},
				],
				default: 'record',
			},

			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { '@version': [{ _cnd: { gte: 2 } }] } },
				options: [
					{
						name: 'Certificate',
						value: 'certificate',
						description: 'OAuth 2.0 client credentials certificates of this integration (experimental)',
					},
					{
						name: 'Record',
						value: 'record',
					},
					{
						name: 'Restlet',
						value: 'restlet',
					},
					{
						name: 'SuiteQL',
						value: 'suiteql',
					},
				],
				default: 'record',
			},

			// ----------------------------------
			//         Certificate Operations
			// ----------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['certificate'],
					},
				},
				options: [
					{
						name: 'Get Many',
						value: 'getAll',
						description:
							'List the certificates uploaded for this integration, e.g. to alert before one expires',
						action: 'Get many certificates',
					},
					{
						name: 'Revoke',
						value: 'revoke',
						description: 'Revoke a certificate so it can no longer be used to obtain tokens',
						action: 'Revoke a certificate',
					},
				],
				default: 'getAll',
			},
			{
				displayName: 'Certificate ID',
				name: 'certificateId',
				type: 'string',
				default: '',
				required: true,
				description:
					'ID of the certificate to revoke. The certificate this credential currently signs with cannot be revoked here.',
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['certificate'],
						operation: ['revoke'],
					},
				},
			},

			// ----------------------------------
			//         Record Operations
			// ----------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [1],
						resource: ['record'],
					},
				},
				options: [
					{
						name: 'Create',
						value: 'create',
						description: 'Create a new record',
						action: 'Create a record',
					},
					{
						name: 'Create or Update',
						value: 'upsert',
						description: 'Create a new record, or update the current one if it already exists (upsert)',
						action: 'Upsert a record',
					},
					{
						name: 'Delete',
						value: 'delete',
						description: 'Delete a record',
						action: 'Delete a record',
					},
					{
						name: 'Get',
						value: 'get',
						description: 'Get a record',
						action: 'Get a record',
					},
					{
						name: 'Get Many',
						value: 'getAll',
						description: 'Get many records',
						action: 'Get many records',
					},
					{
						name: 'Update',
						value: 'update',
						description: 'Update a record',
						action: 'Update a record',
					},
				],
				default: 'get',
			},

			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['record'],
					},
				},
				options: [
					{
						name: 'Create',
						value: 'create',
						description: 'Create a new record',
						action: 'Create a record',
					},
					{
						name: 'Create or Update',
						value: 'upsert',
						description: 'Create a new record, or update the current one if it already exists (upsert)',
						action: 'Upsert a record',
					},
					{
						name: 'Delete',
						value: 'delete',
						description: 'Delete a record',
						action: 'Delete a record',
					},
					{
						name: 'Get',
						value: 'get',
						description: 'Get a record',
						action: 'Get a record',
					},
					{
						name: 'Get Many',
						value: 'getAll',
						description: 'List records. Returns each record\'s ID and links only, unless Fetch Full Records is on.',
						action: 'Get many records',
					},
					{
						name: 'Transform',
						value: 'transform',
						description: 'Create a new record from an existing one, e.g. a sales order into an item fulfillment or invoice',
						action: 'Transform a record',
					},
					{
						name: 'Update',
						value: 'update',
						description: 'Update a record',
						action: 'Update a record',
					},
				],
				default: 'get',
			},

			// ----------------------------------
			//         Restlet Operations
			// ----------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						resource: ['restlet'],
					},
				},
				options: [
					{
						name: 'DELETE',
						value: 'delete',
						description: 'Execute a Restlet DELETE request',
						action: 'Execute a restlet DELETE',
					},
					{
						name: 'GET',
						value: 'get',
						description: 'Execute a Restlet GET request',
						action: 'Execute a restlet GET',
					},
					{
						name: 'POST',
						value: 'post',
						description: 'Execute a Restlet POST request',
						action: 'Execute a restlet POST',
					},
					{
						name: 'PUT',
						value: 'put',
						description: 'Execute a Restlet PUT request',
						action: 'Execute a restlet PUT',
					},
				],
				default: 'get',
			},

			// ----------------------------------
			//         SuiteQL Operations
			// ----------------------------------
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: {
					show: {
						resource: ['suiteql'],
					},
				},
				options: [
					{
						name: 'Execute',
						value: 'execute',
						description: 'Execute a SuiteQL query',
						action: 'Run a query',
					},
				],
				default: 'execute',
			},

			// ----------------------------------
			//         Record Fields
			// ----------------------------------
			recordTypeProperty('The type of record to access. Pick from the list or type its ID, e.g. salesOrder.', {
				show: { resource: ['record'] },
			}),
			{
				displayName: 'Record ID',
				name: 'recordId',
				type: 'string',
				default: '',
				description: 'The internal ID of the record',
				displayOptions: {
					show: {
						resource: ['record'],
						operation: ['get', 'delete', 'update', 'transform'],
					},
				},
			},
			{
				displayName: 'Target Record Type',
				name: 'targetRecordType',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'e.g. itemFulfillment',
				description:
					'The record type to create from the source record, e.g. itemFulfillment or invoice from a salesOrder, or vendorBill from a purchaseOrder',
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['record'],
						operation: ['transform'],
					},
				},
			},
			{
				displayName: 'External ID Field',
				name: 'externalIdField',
				type: 'string',
				default: 'externalid',
				description: 'The field name used to match records for upsert (e.g., "externalid" or a custom field)',
				displayOptions: {
					show: {
						'@version': [1],
						resource: ['record'],
						operation: ['upsert'],
					},
				},
			},
			{
				displayName: 'External ID Value',
				name: 'externalIdValue',
				type: 'string',
				default: '',
				description:
					'The external ID of the record. Version 2 sends it as eid:{value}, so an existing record with this external ID is updated and otherwise a new one is created.',
				displayOptions: {
					show: {
						resource: ['record'],
						operation: ['upsert'],
					},
				},
			},
			{
				displayName: 'External ID',
				name: 'externalId',
				type: 'string',
				default: '',
				placeholder: 'e.g. SHOPIFY-ORDER-1001',
				description:
					'Recommended for transactions. NetSuite stores the value as the record\'s External ID. If a record with this External ID exists, Create fails and changes nothing (use Create or Update to change it). After a failure that does not say whether NetSuite created the record, the node looks for the External ID and does not create a second record.',
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['record'],
						operation: ['create'],
					},
				},
			},
			{
				displayName: 'Fields',
				name: 'fields',
				type: 'collection',
				placeholder: 'Add Field',
				default: {},
				displayOptions: {
					show: {
						resource: ['record'],
						operation: ['create', 'update', 'upsert', 'transform'],
					},
				},
				options: [
					{
						displayName: 'JSON Fields',
						name: 'jsonFields',
						type: 'json',
						default: '{}',
						placeholder: '{"companyname": "Acme Corp", "email": "contact@acme.com"}',
						description: 'JSON object representing the fields to set on the record',
					},
				],
			},

			{
				displayName: 'Write Options',
				name: 'writeOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['record'],
						operation: ['create', 'update', 'upsert'],
					},
				},
				options: [
					{
						displayName: 'Replace Selected Fields',
						name: 'replaceSelectedFields',
						type: 'boolean',
						default: false,
						description:
							'Whether to send replaceSelectedFields=true, so fields and sublists named in Replace Sublists are replaced as a whole rather than merged',
					},
					{
						displayName: 'Replace Sublists',
						name: 'replaceSublists',
						type: 'string',
						default: '',
						placeholder: 'item,addressbook',
						description:
							'Comma-separated sublists to replace instead of merge (sent as replace=...). Lines not in the request are removed from these sublists.',
					},
					{
						displayName: 'Return Full Record',
						name: 'returnFullRecord',
						type: 'boolean',
						default: false,
						description:
							'Whether to read the record back after writing it and return all of its fields. NetSuite itself only returns the new record\'s ID.',
					},
				],
			},
			{
				displayName: 'Options',
				name: 'transformOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['record'],
						operation: ['transform'],
					},
				},
				options: [
					{
						displayName: 'Return Full Record',
						name: 'returnFullRecord',
						type: 'boolean',
						default: false,
						description:
							'Whether to read the new record back and return all of its fields. NetSuite itself only returns the new record\'s ID.',
					},
				],
			},
			{
				displayName: 'Return All',
				name: 'recordReturnAll',
				type: 'boolean',
				default: false,
				description: 'Whether to automatically paginate through all results (may be slow for large datasets)',
				displayOptions: {
					show: {
						resource: ['record'],
						operation: ['getAll'],
					},
				},
			},
			{
				displayName: 'Limit',
				name: 'recordLimit',
				type: 'number',
				default: 1000,
				description: 'Max number of records to return',
				typeOptions: {
					minValue: 1,
				},
				displayOptions: {
					show: {
						resource: ['record'],
						operation: ['getAll'],
						recordReturnAll: [false],
					},
				},
			},
			{
				displayName: 'Options',
				name: 'listOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['record'],
						operation: ['getAll'],
					},
				},
				options: [
					{
						displayName: 'Allow Truncated Results',
						name: 'allowTruncated',
						type: 'boolean',
						default: false,
						description: `Whether to return the rows read so far instead of failing when the ${MAX_PAGES}-page safety limit or NetSuite's 100,000-row cap per query is reached`,
					},
					{
						displayName: 'Fetch Full Records',
						name: 'fetchFullRecords',
						type: 'boolean',
						default: false,
						description:
							'Whether to read each listed record in full (one extra request per record). The list itself only returns each record\'s ID and links.',
					},
					{
						displayName: 'Filter (Q)',
						name: 'q',
						type: 'string',
						default: '',
						placeholder: 'email START_WITH "a" AND isinactive IS false',
						description:
							'NetSuite record collection filter, sent as the q query parameter. For joins or computed columns use the SuiteQL resource.',
					},
				],
			},
			{
				displayName: 'Additional Options',
				name: 'additionalOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: {
						resource: ['record'],
						operation: ['get'],
					},
				},
				options: [
					{
						displayName: 'Expand Sub-Resources',
						name: 'expandSubResources',
						type: 'boolean',
						default: false,
						description: 'Whether to include sublists (line items) in the response',
					},
					{
						displayName: 'Fields',
						name: 'fields',
						type: 'string',
						default: '',
						description: 'Comma-separated list of field names to return, for example companyname,email',
					},
				],
			},

			// ----------------------------------
			//         SuiteQL Fields
			// ----------------------------------
			{
				displayName: 'Query Template',
				name: 'queryTemplate',
				type: 'options',
				options: [
					{
						name: 'Active Customers',
						value: 'activeCustomers',
						description: 'List all active customers with key fields',
					},
					{
						name: 'Custom Query',
						value: 'custom',
						description: 'Write your own SuiteQL query',
					},
					{
						name: 'Employee Directory',
						value: 'employeeDirectory',
						description: 'All active employees with contact details',
					},
					{
						name: 'Inventory Levels',
						value: 'inventoryLevels',
						description: 'Items with on-hand and available quantities',
					},
					{
						name: 'Open Invoices',
						value: 'openInvoices',
						description: 'All unpaid invoices sorted by due date',
					},
					{
						name: 'Recent Sales Orders (30 Days)',
						value: 'recentSalesOrders',
						description: 'Sales orders from the last 30 days',
					},
					{
						name: 'Vendor Bills (30 Days)',
						value: 'recentVendorBills',
						description: 'Vendor bills from the last 30 days',
					},
				],
				default: 'custom',
				description: 'Start with a template query or write your own',
				displayOptions: {
					show: {
						resource: ['suiteql'],
						operation: ['execute'],
					},
				},
			},
			{
				displayName: 'Query',
				name: 'query',
				type: 'string',
				typeOptions: {
					rows: 5,
				},
				default: '',
				placeholder: "SELECT id, companyname, email FROM customer WHERE isinactive = 'F'",
				description: 'The SuiteQL query to execute. With Return All on, end the query with an ORDER BY (for example ORDER BY t.ID) so pages do not overlap or skip rows.',
				displayOptions: {
					show: {
						resource: ['suiteql'],
						operation: ['execute'],
						queryTemplate: ['custom'],
					},
				},
			},
			{
				displayName: 'Return All',
				name: 'returnAll',
				type: 'boolean',
				default: false,
				description: 'Whether to return all results or only up to a given limit',
				displayOptions: {
					show: {
						resource: ['suiteql'],
						operation: ['execute'],
					},
				},
			},
			{
				displayName: 'Limit',
				name: 'limit',
				type: 'number',
				default: 50,
				description: 'Max number of results to return',
				typeOptions: {
					minValue: 1,
				},
				displayOptions: {
					show: {
						resource: ['suiteql'],
						operation: ['execute'],
						returnAll: [false],
					},
				},
			},

			{
				displayName: 'Options',
				name: 'suiteqlOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['suiteql'],
						operation: ['execute'],
					},
				},
				options: [
					{
						displayName: 'Allow Truncated Results',
						name: 'allowTruncated',
						type: 'boolean',
						default: false,
						description: `Whether to return the rows read so far instead of failing when the ${MAX_PAGES}-page safety limit or NetSuite's 100,000-row cap per query is reached`,
					},
					{
						displayName: 'Convert Types',
						name: 'convertTypes',
						type: 'boolean',
						default: false,
						description:
							"Whether to turn 'T' / 'F' into true / false and plain decimal strings (no leading zeros, exactly representable) into numbers. SuiteQL returns every value as a string.",
					},
					{
						displayName: 'Query Parameters',
						name: 'queryParameters',
						type: 'fixedCollection',
						typeOptions: { multipleValues: true },
						placeholder: 'Add Parameter',
						default: {},
						description:
							'Values for the ? placeholders in the query, in order. Each value is written into the query as a literal, so a quote in the data cannot change the query. Use this instead of an expression inside the query text.',
						options: [
							{
								displayName: 'Parameter',
								name: 'values',
								values: [
									{
										displayName: 'Type',
										name: 'type',
										type: 'options',
										default: 'text',
										options: [
											{ name: 'Boolean', value: 'boolean', description: "Written as 'T' or 'F'" },
											{ name: 'Number', value: 'number' },
											{ name: 'Text', value: 'text' },
										],
									},
									{
										displayName: 'Value',
										name: 'value',
										type: 'string',
										default: '',
										description:
											'The value for the next ? in the query. An expression that returns a list fills an IN (?) list. An empty expression result is written as NULL.',
									},
								],
							},
						],
					},
					{
						displayName: 'Page By Column',
						name: 'pageByColumn',
						type: 'string',
						default: '',
						description:
							'Needed to read more than 100,000 rows: NetSuite stops every query there. Enter a column of the result that is a unique whole number, such as the internal ID. The query is then read in order of that column, in as many passes as needed. A query with a join must still return each value of this column once.',
					},
				],
			},

			// ----------------------------------
			//         Restlet Fields
			// ----------------------------------
			{
				displayName: 'Script ID',
				name: 'scriptId',
				type: 'number',
				default: 0,
				required: true,
				description: 'The script ID of the Restlet deployment',
				displayOptions: {
					show: {
						'@version': [1],
						resource: ['restlet'],
					},
				},
			},
			{
				displayName: 'Deploy ID',
				name: 'deployId',
				type: 'number',
				default: 1,
				description: 'The deployment ID of the Restlet (usually 1)',
				displayOptions: {
					show: {
						'@version': [1],
						resource: ['restlet'],
					},
				},
			},
			{
				displayName: 'Script ID',
				name: 'scriptId',
				type: 'string',
				default: '',
				required: true,
				placeholder: 'customscript_my_restlet or 123',
				description:
					'The Restlet script: its script ID (customscript_...) or internal ID. Script IDs stay the same between sandbox and production.',
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['restlet'],
					},
				},
			},
			{
				displayName: 'Deploy ID',
				name: 'deployId',
				type: 'string',
				default: '1',
				required: true,
				placeholder: 'customdeploy_my_restlet or 1',
				description: 'The deployment: its script ID (customdeploy_...) or internal ID',
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
						resource: ['restlet'],
					},
				},
			},
			{
				displayName: 'Body (JSON)',
				name: 'restletBody',
				type: 'json',
				default: '{}',
				description: 'The JSON body to send to the Restlet',
				displayOptions: {
					show: {
						resource: ['restlet'],
						operation: ['post', 'put'],
					},
				},
			},
			{
				displayName: 'Additional Parameters',
				name: 'restletParams',
				type: 'fixedCollection',
				typeOptions: {
					multipleValues: true,
				},
				default: {},
				description: 'Additional query string parameters to send to the Restlet',
				displayOptions: {
					show: {
						resource: ['restlet'],
					},
				},
				options: [
					{
						name: 'parameter',
						displayName: 'Parameter',
						values: [
							{
								displayName: 'Name',
								name: 'name',
								type: 'string',
								default: '',
							},
							{
								displayName: 'Value',
								name: 'value',
								type: 'string',
								default: '',
							},
						],
					},
				],
			},
			{
				displayName: 'Request Options',
				name: 'requestOptions',
				type: 'collection',
				placeholder: 'Add Option',
				default: {},
				displayOptions: {
					show: {
						'@version': [{ _cnd: { gte: 2 } }],
					},
				},
				options: [
					{
						displayName: 'Max Retries',
						name: 'maxRetries',
						type: 'number',
						default: DEFAULT_MAX_RETRIES,
						typeOptions: { minValue: 0, maxValue: 10 },
						description:
							'How many times to retry a request NetSuite rejected for its concurrency limit (HTTP 429), honouring Retry-After. Reads, upserts and deletes are also retried on 502/503/504 and network errors; creates without an External ID and Restlet POST/PUT/DELETE are not. 0 disables retries.',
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

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const resource = this.getNodeParameter('resource', 0) as string;
		const operation = this.getNodeParameter('operation', 0) as string;
		const credentials = await this.getCredentials('netSuiteInvoqApi');
		const typeVersion = this.getNode().typeVersion;
		const maxRetries =
			typeVersion >= 2
				? (((this.getNodeParameter('requestOptions', 0, {}) as IDataObject).maxRetries as number | undefined) ??
					DEFAULT_MAX_RETRIES)
				: DEFAULT_MAX_RETRIES;
		const concurrency = concurrencyLimitFor(credentials);
		const ctx: OperationContext = {
			fn: this,
			typeVersion,
			suiteTalkBase: buildSuiteTalkBaseUrl(credentials.accountId as string),
			restletBase: buildRestletBaseUrl(credentials.accountId as string),
			request: async (options: IHttpRequestOptions, idempotent?: boolean) =>
				await netSuiteRequest.call(this, options, { idempotent, maxRetries, concurrency }),
		};

		for (let i = 0; i < items.length; i++) {
			try {
				let results: IDataObject[] = [];
				if (resource === 'record') {
					results = await executeRecord(ctx, operation, i);
				} else if (resource === 'suiteql') {
					results = await executeSuiteQL(ctx, i);
				} else if (resource === 'restlet') {
					results = await executeRestlet(ctx, operation, i);
				} else if (resource === 'certificate' && typeVersion >= 2) {
					results = await executeCertificate(ctx, operation, i, credentials);
				}

				const executionData = this.helpers.constructExecutionMetaData(
					this.helpers.returnJsonArray(results),
					{ itemData: { item: i } },
				);
				// Not push(...spread): a large result set would overflow the call stack.
				for (const entry of executionData) returnData.push(entry);
			} catch (error) {
				if (error instanceof NodeOperationError) {
					if (this.continueOnFail()) {
						returnData.push({ json: { error: error.message }, pairedItem: { item: i } });
						continue;
					}
					throw new NodeOperationError(this.getNode(), error, { itemIndex: i });
				}

				const info = describeNetSuiteError(error, { restlet: resource === 'restlet' });
				const errorMessage = info.hint ? `${info.message} — ${info.hint}` : info.message;
				// Message only: the error object can hold the request headers (access token) and body
				this.logger.error(`NetSuite error: ${errorMessage}`);

				if (this.continueOnFail()) {
					// v2: the parts of the failure as fields, so a workflow can branch on status or code
					const json: IDataObject =
						typeVersion >= 2 ? { error: errorMessage, ...info, message: undefined } : { error: errorMessage };
					delete json.message;
					delete json.hint;
					returnData.push({ json, pairedItem: { item: i } });
					continue;
				}
				if (typeVersion < 2 || info.status === undefined) {
					throw new NodeOperationError(this.getNode(), errorMessage, { itemIndex: i });
				}
				// A new object, not the caught error: that one can hold the request headers
				throw new NodeApiError(
					this.getNode(),
					{ message: info.message, status: info.status, codes: info.codes, paths: info.paths },
					{
						message: info.message,
						description: [
							info.hint,
							info.method && info.path ? `Request: ${info.method} ${info.path}` : '',
							info.attempts && info.attempts > 1 ? `Sent ${info.attempts} times.` : '',
						]
							.filter(Boolean)
							.join(' '),
						httpCode: String(info.status),
						itemIndex: i,
					},
				);
			}
		}

		return [returnData];
	}
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

interface OperationContext {
	fn: IExecuteFunctions;
	typeVersion: number;
	suiteTalkBase: string;
	restletBase: string;
	/** idempotent: whether a 5xx / network failure may be retried (defaults from the method) */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	request: (options: IHttpRequestOptions, idempotent?: boolean) => Promise<any>;
}

function jsonParameter(
	ctx: OperationContext,
	name: string,
	label: string,
	i: number,
	options: { allowArray?: boolean } = {},
): IDataObject | IDataObject[] {
	try {
		return parseJsonInput(ctx.fn.getNodeParameter(name, i, '{}'), label, options);
	} catch (error) {
		throw new NodeOperationError(ctx.fn.getNode(), (error as Error).message, { itemIndex: i });
	}
}

function requireParameter(ctx: OperationContext, name: string, label: string, i: number): string {
	const value = String(ctx.fn.getNodeParameter(name, i, '') ?? '').trim();
	if (!value) {
		throw new NodeOperationError(ctx.fn.getNode(), `${label} is required`, { itemIndex: i });
	}
	return value;
}

/** v2 guard for the MAX_PAGES safety cap: fail loudly unless the user opted in */
function reportTruncation(ctx: OperationContext, i: number, allowTruncated: boolean, rows: number): void {
	if (ctx.typeVersion < 2) return;
	const message = `Pagination stopped at the ${MAX_PAGES}-page safety limit after ${rows} rows while NetSuite reported more data.`;
	if (!allowTruncated) {
		throw new NodeOperationError(
			ctx.fn.getNode(),
			`${message} Narrow the query or use a Limit, or turn on "Allow Truncated Results" to accept partial results.`,
			{ itemIndex: i },
		);
	}
	if (typeof ctx.fn.addExecutionHints === 'function') {
		ctx.fn.addExecutionHints({ message, type: 'warning', location: 'outputPane' });
	} else {
		ctx.fn.logger.warn(message);
	}
}

/**
 * NetSuite ended the result early although it reported more rows (its
 * per-query row cap). v2 fails unless the user opted in; v1 keeps returning
 * the rows it got, with a warning, as it always did.
 */
function reportCap(
	ctx: OperationContext,
	i: number,
	allowTruncated: boolean,
	rows: number,
	totalResults: number | undefined,
	advice: string,
): void {
	const message = `NetSuite returned ${rows} of ${totalResults ?? 'more'} rows and then stopped: it serves at most ${SUITEQL_MAX_ROWS} rows per query.`;
	if (ctx.typeVersion >= 2 && !allowTruncated) {
		throw new NodeOperationError(
			ctx.fn.getNode(),
			`${message} ${advice}, or turn on "Allow Truncated Results" to accept partial results.`,
			{ itemIndex: i },
		);
	}
	if (typeof ctx.fn.addExecutionHints === 'function') {
		ctx.fn.addExecutionHints({ message: `${message} ${advice}.`, type: 'warning', location: 'outputPane' });
	} else {
		ctx.fn.logger.warn(message);
	}
}

/**
 * "Return Full Record": read the record that was just written. The write is
 * done, so a failed read must not turn the item into an error: a retry of the
 * item would write a second time. The ID is returned with a warning instead.
 */
async function readAfterWrite(ctx: OperationContext, url: string, result: IDataObject): Promise<IDataObject> {
	try {
		return (await ctx.request({ method: 'GET', url })) as IDataObject;
	} catch (error) {
		const warning = `The record was written, but the read after it failed: ${parseNetSuiteError(error)}`;
		if (typeof ctx.fn.addExecutionHints === 'function') {
			ctx.fn.addExecutionHints({ message: warning, type: 'warning', location: 'outputPane' });
		}
		return { ...result, warning };
	}
}

/** A request whose failure the caller inspects before it decides to report it */
async function attempt(
	ctx: OperationContext,
	options: IHttpRequestOptions,
	idempotent?: boolean,
): Promise<{ response?: unknown; failure?: unknown }> {
	try {
		return { response: await ctx.request(options, idempotent) };
	} catch (failure) {
		return { failure: failure ?? new Error('Unknown error') };
	}
}

/**
 * Look for a record by its external ID. `id` is set when it exists; `failure`
 * when NetSuite did not answer the question (anything but a 404).
 */
async function findByExternalId(ctx: OperationContext, url: string): Promise<{ id?: string; failure?: unknown }> {
	const { response, failure } = await attempt(ctx, { method: 'GET', url, qs: { fields: 'id' } });
	if (!failure) return { id: String((response as IDataObject)?.id ?? '') || 'unknown' };
	return extractStatusCode(failure) === 404 ? {} : { failure };
}

async function executeRecord(ctx: OperationContext, operation: string, i: number): Promise<IDataObject[]> {
	const { fn, suiteTalkBase, typeVersion } = ctx;
	const isV2 = typeVersion >= 2;
	const checked = <T>(check: () => T): T => {
		try {
			return check();
		} catch (error) {
			throw new NodeOperationError(fn.getNode(), (error as Error).message, { itemIndex: i });
		}
	};
	const recordType = checked(() =>
		assertIdentifier(fn.getNodeParameter('recordType', i, '', { extractValue: true }) as string, 'Record Type'),
	);
	const recordUrl = `${suiteTalkBase}/record/v1/${recordType}`;
	const refUrl = (id: string) =>
		`${recordUrl}/${isV2 ? encodeRecordRef(id) : checked(() => assertPathValue(id, 'Record ID'))}`;
	const writeOptions = !isV2
		? {}
		: ((operation === 'transform'
				? fn.getNodeParameter('transformOptions', i, {})
				: fn.getNodeParameter('writeOptions', i, {})) as IDataObject);
	const writeQs = isV2 && operation !== 'transform' ? buildWriteQs(writeOptions) : {};

	const finishWrite = async (response: unknown, fallbackId?: string): Promise<IDataObject[]> => {
		const result = buildWriteResult(response, fallbackId);
		if (writeOptions.returnFullRecord && result.id) {
			return [await readAfterWrite(ctx, refUrl(String(result.id)), result)];
		}
		return [result];
	};

	if (operation === 'get') {
		const recordId = requireParameter(ctx, 'recordId', 'Record ID', i);
		const additionalOptions = fn.getNodeParameter('additionalOptions', i, {}) as IDataObject;
		const qs: IDataObject = {};
		if (additionalOptions.fields) qs.fields = additionalOptions.fields;
		if (additionalOptions.expandSubResources) qs.expandSubResources = 'true';
		return [(await ctx.request({ method: 'GET', url: refUrl(recordId), qs })) as IDataObject];
	}

	if (operation === 'getAll') {
		const returnAll = fn.getNodeParameter('recordReturnAll', i, false) as boolean;
		const limit = returnAll ? NETSUITE_MAX_PAGE_SIZE : (fn.getNodeParameter('recordLimit', i, 1000) as number);

		if (!isV2) {
			// v1: unchanged link-following pagination
			const qs: IDataObject = { limit };
			const allRecords: IDataObject[] = [];
			let nextUrl: string | undefined = recordUrl;
			let pageCount = 0;
			while (nextUrl && pageCount < MAX_PAGES) {
				pageCount++;
				const response = (await ctx.request({ method: 'GET', url: nextUrl, qs })) as IDataObject;
				allRecords.push(...((response.items as IDataObject[]) || []));
				if (!returnAll) {
					nextUrl = undefined;
				} else {
					const links = (response.links as Array<{ rel: string; href: string }>) || [];
					nextUrl = links.find((l) => l.rel === 'next')?.href;
					if (nextUrl) Object.keys(qs).forEach((key) => delete qs[key]);
				}
			}
			return allRecords;
		}

		const listOptions = fn.getNodeParameter('listOptions', i, {}) as IDataObject;
		const q = String(listOptions.q ?? '').trim();
		const { items, truncated, capped, totalResults } = await collectPages(
			async (pageLimit, offset) => {
				const response = (await ctx.request({
					method: 'GET',
					url: recordUrl,
					qs: { limit: pageLimit, offset, ...(q ? { q } : {}) },
				})) as IDataObject;
				return {
					items: (response.items as IDataObject[]) || [],
					hasMore: Boolean(response.hasMore),
					totalResults: readTotalResults(response),
				};
			},
			{ returnAll, limit },
		);
		if (truncated) reportTruncation(ctx, i, Boolean(listOptions.allowTruncated), items.length);
		if (capped) {
			reportCap(
				ctx,
				i,
				Boolean(listOptions.allowTruncated),
				items.length,
				totalResults,
				'Narrow the list with "Filter (q)", or use the SuiteQL resource with "Page By Column"',
			);
		}
		if (!listOptions.fetchFullRecords) return items;
		const full: IDataObject[] = [];
		for (const item of items) {
			if (item.id === undefined || item.id === null) {
				full.push(item);
				continue;
			}
			full.push((await ctx.request({ method: 'GET', url: refUrl(String(item.id)) })) as IDataObject);
		}
		return full;
	}

	if (operation === 'create') {
		const body = jsonParameter(ctx, 'fields.jsonFields', 'Fields', i);
		const externalId = isV2 ? String(fn.getNodeParameter('externalId', i, '') ?? '').trim() : '';
		if (externalId) {
			const url = `${suiteTalkBase}/record/v1/${buildUpsertPath(recordType, externalId, typeVersion)}`;
			// Create must not change a record that is there already: the PUT below is an upsert.
			const existing = await findByExternalId(ctx, url);
			// Not known whether the record exists: stop, a PUT could change it
			if (existing.failure) throw existing.failure;
			if (existing.id) {
				throw new NodeOperationError(
					fn.getNode(),
					`A ${recordType} with external ID "${externalId}" already exists (internal ID ${existing.id}). Nothing was changed.`,
					{
						itemIndex: i,
						description: 'Use the operation "Create or Update" to change an existing record, or use a different external ID.',
					},
				);
			}
			const put = await attempt(
				ctx,
				{
					method: 'PUT',
					url,
					qs: writeQs,
					body,
					headers: { 'Content-Type': 'application/json' },
					returnFullResponse: true,
				},
				// With lines in the body a second PUT would add them again: see isRepeatableUpsert
				isRepeatableUpsert(body, writeOptions.replaceSublists),
			);
			if (!put.failure) return await finishWrite(put.response);
			// Result unknown: the external ID tells whether NetSuite created the record.
			const made = isUnknownOutcome(put.failure) ? await findByExternalId(ctx, url) : {};
			if (!made.id) throw put.failure;
			return await finishWrite(undefined, made.id === 'unknown' ? undefined : made.id);
		}
		// A plain POST is never retried on 5xx / network errors: it may already have created the record.
		const response = await ctx.request(
			{
				method: 'POST',
				url: recordUrl,
				...(isV2 ? { qs: writeQs } : {}),
				body,
				headers: { 'Content-Type': 'application/json' },
				...(isV2 ? { returnFullResponse: true } : {}),
			},
			false,
		);
		if (!isV2) return response ? [response as IDataObject] : [];
		return await finishWrite(response);
	}

	if (operation === 'update') {
		const recordId = requireParameter(ctx, 'recordId', 'Record ID', i);
		const body = jsonParameter(ctx, 'fields.jsonFields', 'Fields', i);
		const response = await ctx.request(
			{
				method: 'PATCH',
				url: refUrl(recordId),
				...(isV2 ? { qs: writeQs } : {}),
				body,
				headers: { 'Content-Type': 'application/json' },
				...(isV2 ? { returnFullResponse: true } : {}),
			},
			false,
		);
		if (!isV2) return response ? [response as IDataObject] : [];
		return await finishWrite(response, recordId);
	}

	if (operation === 'upsert') {
		const externalIdValue = requireParameter(ctx, 'externalIdValue', 'External ID Value', i);
		const externalIdField = isV2
			? 'externalid'
			: checked(() => assertIdentifier(fn.getNodeParameter('externalIdField', i) as string, 'External ID Field'));
		if (!isV2) checked(() => assertPathValue(externalIdValue, 'External ID Value'));
		const body = jsonParameter(ctx, 'fields.jsonFields', 'Fields', i);
		const response = await ctx.request(
			{
				method: 'PUT',
				url: `${suiteTalkBase}/record/v1/${buildUpsertPath(recordType, externalIdValue, typeVersion, externalIdField)}`,
				...(isV2 ? { qs: writeQs } : {}),
				body,
				headers: { 'Content-Type': 'application/json' },
				...(isV2 ? { returnFullResponse: true } : {}),
			},
			// v2: with lines in the body a second PUT would add them again (see isRepeatableUpsert)
			isV2 ? isRepeatableUpsert(body, writeOptions.replaceSublists) : undefined,
		);
		if (!isV2) return response ? [response as IDataObject] : [];
		return await finishWrite(response);
	}

	if (operation === 'transform' && isV2) {
		const recordId = requireParameter(ctx, 'recordId', 'Record ID', i);
		const targetType = checked(() =>
			assertIdentifier(requireParameter(ctx, 'targetRecordType', 'Target Record Type', i), 'Target Record Type'),
		);
		const body = jsonParameter(ctx, 'fields.jsonFields', 'Fields', i);
		// Creates a record: never retried on 5xx / network errors.
		const response = await ctx.request(
			{
				method: 'POST',
				url: `${suiteTalkBase}/record/v1/${buildTransformPath(recordType, recordId, targetType)}`,
				body,
				headers: { 'Content-Type': 'application/json' },
				returnFullResponse: true,
			},
			false,
		);
		const result = buildWriteResult(response);
		if (writeOptions.returnFullRecord && result.id) {
			return [
				await readAfterWrite(
					ctx,
					`${suiteTalkBase}/record/v1/${targetType}/${encodeRecordRef(String(result.id))}`,
					result,
				),
			];
		}
		return [result];
	}

	if (operation === 'delete') {
		const recordId = requireParameter(ctx, 'recordId', 'Record ID', i);
		await ctx.request({ method: 'DELETE', url: refUrl(recordId) });
		return [{ success: true, id: recordId }];
	}

	throw new NodeOperationError(fn.getNode(), `Unsupported record operation: ${operation}`, { itemIndex: i });
}

async function executeSuiteQL(ctx: OperationContext, i: number): Promise<IDataObject[]> {
	const { fn, suiteTalkBase } = ctx;
	const queryTemplate = fn.getNodeParameter('queryTemplate', i, 'custom') as string;
	const rawQuery =
		queryTemplate === 'custom' ? (fn.getNodeParameter('query', i) as string) : SUITEQL_TEMPLATES[queryTemplate];
	const returnAll = fn.getNodeParameter('returnAll', i, false) as boolean;
	const limit = returnAll ? NETSUITE_MAX_PAGE_SIZE : (fn.getNodeParameter('limit', i, 50) as number);
	const options = ctx.typeVersion >= 2 ? (fn.getNodeParameter('suiteqlOptions', i, {}) as IDataObject) : {};
	const parameters = ((options.queryParameters as IDataObject | undefined)?.values ?? []) as Array<{
		value: unknown;
		type?: SuiteQLParameterType;
	}>;
	let query = rawQuery;
	// Without parameters the query is sent as written, so a ? in an existing query keeps working
	if (parameters.length > 0) {
		try {
			query = bindSuiteQLParameters(rawQuery, parameters);
		} catch (error) {
			throw new NodeOperationError(fn.getNode(), (error as Error).message, { itemIndex: i });
		}
	}

	const fetchPage = async (q: string, pageLimit: number, offset: number) => {
		const response = (await ctx.request(
			{
				method: 'POST',
				url: `${suiteTalkBase}/query/v1/suiteql`,
				qs: { limit: pageLimit, offset },
				body: { q },
				headers: { 'Content-Type': 'application/json', Prefer: 'transient' },
			},
			true, // read-only query: safe to repeat
		)) as IDataObject;
		return {
			items: (response.items as IDataObject[]) || [],
			hasMore: Boolean(response.hasMore),
			totalResults: readTotalResults(response),
		};
	};

	const pageByColumn = String(options.pageByColumn ?? '').trim();
	const result = pageByColumn
		? await collectByKey(fetchPage, {
				query,
				keyColumn: pageByColumn,
				returnAll,
				limit,
				fail: (message) => {
					throw new NodeOperationError(fn.getNode(), message, { itemIndex: i });
				},
			})
		: await collectPages(async (pageLimit, offset) => await fetchPage(query, pageLimit, offset), { returnAll, limit });
	const { items, truncated, capped, totalResults } = result;
	if (truncated) reportTruncation(ctx, i, Boolean(options.allowTruncated), items.length);
	if (capped) {
		reportCap(
			ctx,
			i,
			Boolean(options.allowTruncated),
			items.length,
			totalResults,
			ctx.typeVersion >= 2
				? 'Set the option "Page By Column" to a unique whole-number column of the result (for example id) to read all rows'
				: 'Add a WHERE clause that splits the data into ranges of at most 100,000 rows, or use a version 2 node with "Page By Column"',
		);
	}
	if (ctx.typeVersion < 2) return items;
	const shape = { stripLinks: true, convertTypes: Boolean(options.convertTypes) };
	return items.map((row) => shapeSuiteQlRow(row, shape));
}

async function executeCertificate(
	ctx: OperationContext,
	operation: string,
	i: number,
	credentials: IDataObject,
): Promise<IDataObject[]> {
	const { fn } = ctx;
	const accountId = String(credentials.accountId ?? '');
	const clientId = String(credentials.consumerKey ?? '');
	const request = async (options: IHttpRequestOptions) =>
		await ctx.request(options, String(options.method ?? 'GET').toUpperCase() === 'GET');

	if (operation === 'getAll') {
		const certificates = await listCertificates(request, accountId, clientId);
		if (i === 0 && credentials.rotationEnabled && credentials.rotationStatus) {
			const message = `Certificate rotation: ${String(credentials.rotationStatus)}`;
			if (typeof fn.addExecutionHints === 'function') {
				fn.addExecutionHints({ message, type: 'info', location: 'outputPane' });
			}
		}
		return certificates;
	}

	if (operation === 'revoke') {
		const certificateId = requireParameter(ctx, 'certificateId', 'Certificate ID', i);
		if (certificateId === String(credentials.certificateId ?? '').trim()) {
			throw new NodeOperationError(
				fn.getNode(),
				'This is the certificate the credential signs with; revoking it would lock this credential out',
				{ itemIndex: i },
			);
		}
		await revokeCertificate(request, accountId, clientId, certificateId);
		return [{ success: true, certificateId }];
	}

	throw new NodeOperationError(fn.getNode(), `Unsupported certificate operation: ${operation}`, { itemIndex: i });
}

async function executeRestlet(ctx: OperationContext, operation: string, i: number): Promise<IDataObject[]> {
	const { fn } = ctx;
	let scriptId = fn.getNodeParameter('scriptId', i) as number | string;
	let deployId = fn.getNodeParameter('deployId', i, 1) as number | string;
	if (ctx.typeVersion >= 2) {
		scriptId = String(scriptId ?? '').trim();
		deployId = String(deployId ?? '').trim() || '1';
		if (!scriptId) {
			throw new NodeOperationError(fn.getNode(), 'Script ID is required', { itemIndex: i });
		}
	}
	const method = operation.toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE';

	const qs: IDataObject = { script: scriptId, deploy: deployId };
	const additionalParams = fn.getNodeParameter('restletParams.parameter', i, []) as Array<{
		name: string;
		value: string;
	}>;
	for (const param of additionalParams) {
		if (param.name) qs[param.name] = param.value;
	}

	const requestOptions: IHttpRequestOptions = {
		method,
		url: ctx.restletBase,
		qs,
		headers: { 'Content-Type': 'application/json' },
	};
	if (method === 'POST' || method === 'PUT') {
		requestOptions.body = jsonParameter(ctx, 'restletBody', 'Restlet Body', i, { allowArray: true });
	}

	// Restlets run arbitrary SuiteScript, so only GET is treated as safe to repeat
	// after a 5xx or network error. 429 / concurrency errors are retried for all methods.
	const response = (await ctx.request(requestOptions, method === 'GET')) as
		| IDataObject
		| IDataObject[]
		| undefined;
	if (Array.isArray(response)) return response;
	return response ? [response] : [];
}
