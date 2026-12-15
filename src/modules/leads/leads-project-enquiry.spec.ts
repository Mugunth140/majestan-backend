import { LeadsService } from './leads.service';

function makeService(db: { projectRow: any }) {
  const queries: any[] = [];
  const qb: any = {
    from: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getRawOne: jest.fn().mockResolvedValue(db.projectRow),
    insert: jest.fn().mockReturnThis(),
    into: jest.fn().mockReturnThis(),
    values: jest.fn((v: any) => {
      queries.push(v);
      return qb;
    }),
    execute: jest.fn().mockResolvedValue({ identifiers: [{ id: 78 }], raw: { insertId: 78 } }),
  };
  const repository = {findOne:jest.fn()};
  const dataSource = { getRepository:()=>repository, createQueryBuilder: jest.fn().mockReturnValue(qb) } as any;
  const crmForwarding = { forwardEnquiry: jest.fn().mockResolvedValue(undefined) } as any;
  return { service: new LeadsService(dataSource, crmForwarding), queries, qb, crmForwarding,repository };
}

/**
 * The id the client asks for. The DB row deliberately resolves to a DIFFERENT
 * id (RESOLVED_ID below) so every assertion about the insert / CRM forward
 * proves those use the resolved row rather than echoing the client's value.
 */
const CLIENT_PROJECT_ID = 25;
const RESOLVED_ID = 9;

const ENQUIRY = {
  projectId: CLIENT_PROJECT_ID,
  name: 'Rahul',
  phone: '9876543210',
  intent: 'enquiry',
} as any;

const RESOLVED_ROW = { id: RESOLVED_ID, projectCode: 'MJ-PRJ-009', slug: 'some-project-mj-prj-009', projectType: 'Apartment' };

/**
 * A calendar date `daysAhead` from now, in the exact 'YYYY-MM-DD' form the
 * service's own date helper produces (and the only form it accepts). Computed
 * rather than hardcoded so these cases never expire into the past-date branch,
 * and assembled from date parts so it does not inherit an ICU dependency.
 */
function dateAhead(daysAhead: number): string {
  const d = new Date();
  d.setDate(d.getDate() + daysAhead);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

const VALID_VISIT_DATE = dateAhead(7);

describe('createProjectEnquiry', () => {
  it('inserts with the DB-resolved project id, looked up by the client id', async () => {
    const { service, queries, qb } = makeService({ projectRow: RESOLVED_ROW });
    await expect(service.createProjectEnquiry(ENQUIRY, 42)).resolves.toEqual({ id: 78, submitted: true });
    // The client's id drives the lookup…
    expect(qb.where).toHaveBeenCalledWith('p.id = :id', { id: CLIENT_PROJECT_ID });
    // …and the DB row's id drives the insert. If these two ever collapse, the
    // "insert and forward use the resolved id" constraint is no longer covered.
    expect(queries[0]).toEqual(
      expect.objectContaining({ projectId: RESOLVED_ID, propertyId: null, userId: 42, name: 'Rahul', phone: '9876543210' }),
    );
    expect(queries[0].projectId).not.toBe(CLIENT_PROJECT_ID);
  });

  it('404s when the project does not exist', async () => {
    const { service } = makeService({ projectRow: null });
    const err = await service.createProjectEnquiry(ENQUIRY, 42).catch((e) => e);
    expect(err?.message).toContain('Project not found');
    expect(err?.status).toBe(404);
  });

  it('requires date and slot for a visit, and rejects past dates', async () => {
    const { service } = makeService({ projectRow: RESOLVED_ROW });
    await expect(
      service.createProjectEnquiry({ ...ENQUIRY, intent: 'site_visit' }, 42),
    ).rejects.toThrow('Visit date and time slot are required');
    await expect(
      service.createProjectEnquiry({ ...ENQUIRY, intent: 'site_visit', visitDate: '2000-01-01', visitSlot: '11:00' }, 42),
    ).rejects.toThrow('Visit date cannot be in the past');
    await expect(
      service.createProjectEnquiry({ ...ENQUIRY, intent: 'site_visit', visitDate: VALID_VISIT_DATE, visitSlot: '09:30' }, 42),
    ).rejects.toThrow('Invalid visit slot');
    await expect(
      service.createProjectEnquiry({ ...ENQUIRY, intent: 'site_visit', visitDate: '2999-01-01', visitSlot: '11:00' }, 42),
    ).rejects.toThrow('Visit date cannot be more than 3 months ahead');
  });

  it('rejects a visit date that is not exactly YYYY-MM-DD', async () => {
    // @IsDateString() also accepts the compact-ISO form, and a raw string
    // comparison silently lets it through the past-date check.
    const { service } = makeService({ projectRow: RESOLVED_ROW });
    await expect(
      service.createProjectEnquiry(
        { ...ENQUIRY, intent: 'site_visit', visitDate: VALID_VISIT_DATE.replace(/-/g, ''), visitSlot: '11:00' },
        42,
      ),
    ).rejects.toThrow('Invalid visit date');
  });

  it('drops visit fields on a plain enquiry', async () => {
    // The site's own @IsDateString() accepts a full ISO datetime, and this
    // forward is fire-and-forget — a MySQL DATE-column rejection on the CRM
    // side would only ever be logged, silently losing the lead. Visit fields
    // are meaningful only for a visit intent, so an enquiry never forwards
    // them, whatever the client sent.
    const { service, crmForwarding } = makeService({ projectRow: RESOLVED_ROW });
    await service.createProjectEnquiry(
      { ...ENQUIRY, intent: 'enquiry', visitDate: `${VALID_VISIT_DATE}T10:00:00Z`, visitSlot: '11:00' },
      42,
    );

    const forwarded = crmForwarding.forwardEnquiry.mock.calls[0][0];
    expect(forwarded).not.toHaveProperty('visitDate');
    expect(forwarded).not.toHaveProperty('visitSlot');
    // The enquiry itself still forwards — only the meaningless visit data goes.
    expect(forwarded).toEqual(expect.objectContaining({ intent: 'enquiry', projectId: RESOLVED_ID }));
  });

  it('forwards the resolved id and canonical code/slug, ignoring spoofed ones', async () => {
    const { service, crmForwarding } = makeService({ projectRow: RESOLVED_ROW });
    await service.createProjectEnquiry(
      {
        ...ENQUIRY,
        intent: 'site_visit',
        visitDate: VALID_VISIT_DATE,
        visitSlot: '11:00',
        projectCode: 'SPOOFED',
        slug: 'SPOOFED-SLUG',
        message: 'hi',
      },
      42,
    );
    expect(crmForwarding.forwardEnquiry).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'Website – Project page',
        projectId: RESOLVED_ID,
        projectCode: 'MJ-PRJ-009',
        projectSlug: 'some-project-mj-prj-009',
        intent: 'site_visit',
        visitDate: VALID_VISIT_DATE,
        visitSlot: '11:00',
      }),
    );
    // DB-canonical values win over client-sent ones, and the client's own
    // projectId is never echoed back.
    expect(crmForwarding.forwardEnquiry).not.toHaveBeenCalledWith(
      expect.objectContaining({ projectId: CLIENT_PROJECT_ID }),
    );
    expect(crmForwarding.forwardEnquiry).not.toHaveBeenCalledWith(
      expect.objectContaining({ projectCode: 'SPOOFED' }),
    );
    expect(crmForwarding.forwardEnquiry).not.toHaveBeenCalledWith(
      expect.objectContaining({ projectSlug: 'SPOOFED-SLUG' }),
    );
  });

  it('still reports success when the CRM forward rejects', async () => {
    // Fire-and-forget: a CRM outage must not turn into a failed submission.
    const { service, crmForwarding } = makeService({ projectRow: RESOLVED_ROW });
    crmForwarding.forwardEnquiry.mockRejectedValue(new Error('CRM gateway down'));
    await expect(service.createProjectEnquiry(ENQUIRY, 42)).resolves.toEqual({ id: 78, submitted: true });
    expect(crmForwarding.forwardEnquiry).toHaveBeenCalledTimes(1);
  });
});


describe('project accepted-submission identity',()=>{
 it('returns one accepted record on repeated delivery and forwards the same identity',async()=>{
  const {service,qb,queries,repository,crmForwarding}=makeService({projectRow:RESOLVED_ROW});
  const payload={...ENQUIRY,analyticsSubmissionId:'11111111-1111-4111-8111-111111111111'};
  const first=await service.createProjectEnquiry(payload,42);
  repository.findOne.mockResolvedValue({...queries[0],id:78});qb.execute.mockRejectedValue({code:'ER_DUP_ENTRY'});
  expect(await service.createProjectEnquiry(payload,42)).toEqual(first);
  expect(crmForwarding.forwardEnquiry.mock.calls.map((args:unknown[])=> (args[0] as {analyticsSubmissionId:string}).analyticsSubmissionId)).toEqual([payload.analyticsSubmissionId,payload.analyticsSubmissionId]);
 });
 it('rejects an identity reused for changed submission contents',async()=>{
  const {service,qb,queries,repository}=makeService({projectRow:RESOLVED_ROW});
  const payload={...ENQUIRY,analyticsSubmissionId:'11111111-1111-4111-8111-111111111111'};
  await service.createProjectEnquiry(payload,42);repository.findOne.mockResolvedValue({...queries[0],id:78});qb.execute.mockRejectedValue({code:'ER_DUP_ENTRY'});
  await expect(service.createProjectEnquiry({...payload,message:'Different enquiry'},42)).rejects.toThrow('Submission ID conflicts');
 });

  describe('off-market project', () => {
    it('refuses a site visit and inserts nothing', async () => {
      const { service, queries, crmForwarding } = makeService({
        projectRow: { ...RESOLVED_ROW, status: 'booked' },
      });
      await expect(
        service.createProjectEnquiry(
          {
            ...ENQUIRY,
            intent: 'site_visit',
            visitDate: VALID_VISIT_DATE,
            visitSlot: '11:00',
          },
          42,
        ),
      ).rejects.toThrow('no longer active');
      expect(queries).toHaveLength(0);
      expect(crmForwarding.forwardEnquiry).not.toHaveBeenCalled();
    });

    it('keeps the listing on the lead and flags the CRM forward as wanting alternatives', async () => {
      const { service, queries, crmForwarding } = makeService({
        projectRow: { ...RESOLVED_ROW, status: 'booked' },
      });
      await service.createProjectEnquiry(
        {
          ...ENQUIRY,
          message:
            'Listing no longer active: visitor wants similar available options.',
        },
        42,
      );
      expect(queries[0]).toEqual(
        expect.objectContaining({
          projectId: RESOLVED_ID,
          message: expect.stringContaining(
            'visitor wants similar available options',
          ),
        }),
      );
      expect(crmForwarding.forwardEnquiry).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: RESOLVED_ID,
          intent: 'enquiry',
          preferences: expect.objectContaining({ wantsAlternatives: true }),
        }),
      );
    });

    it('leaves an on-market project forward unflagged and open to visits', async () => {
      const { service, crmForwarding } = makeService({
        projectRow: { ...RESOLVED_ROW, status: 'published' },
      });
      await service.createProjectEnquiry(
        {
          ...ENQUIRY,
          intent: 'site_visit',
          visitDate: VALID_VISIT_DATE,
          visitSlot: '11:00',
        },
        42,
      );
      expect(
        crmForwarding.forwardEnquiry.mock.calls[0][0].preferences,
      ).not.toHaveProperty('wantsAlternatives');
    });
  });
});
