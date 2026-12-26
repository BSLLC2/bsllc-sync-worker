-- The dashboard's own definitions (ensureSchema) of the tables the apply step reads and writes,
-- dumped without foreign keys. For verify-ads-r207-apply.ts only; regenerate with pg_dump --schema-only.
CREATE TABLE ads_audit_runs (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    ran_at timestamp with time zone DEFAULT now() NOT NULL,
    ruleset_version integer NOT NULL,
    scoped boolean DEFAULT false NOT NULL,
    outcome text NOT NULL,
    reason text,
    summary_json text
);
CREATE TABLE ads_autonomy_decisions (
    id text NOT NULL,
    run_id text NOT NULL,
    decided_at timestamp with time zone DEFAULT now() NOT NULL,
    client_id text NOT NULL,
    account_id text NOT NULL,
    finding_id text,
    operation text NOT NULL,
    mode text NOT NULL,
    verdict text NOT NULL,
    gates_json text,
    live_blockers_json text,
    inputs_json text,
    chosen_json text,
    alternatives_json text,
    expected_effect_json text,
    conflict_json text,
    spend_json text,
    human_verdict text,
    reviewed_by text,
    reviewed_at timestamp with time zone,
    review_note text,
    realized_json text
);
CREATE TABLE ads_autonomy_switches (
    id text NOT NULL,
    scope text NOT NULL,
    client_id text,
    operation text,
    stopped boolean DEFAULT true NOT NULL,
    covers text DEFAULT 'automation'::text NOT NULL,
    set_by text NOT NULL,
    set_at timestamp with time zone DEFAULT now() NOT NULL,
    reason text
);
CREATE TABLE ads_campaign_conversion_actions (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    campaign_id text NOT NULL,
    conversion_action_id text NOT NULL,
    conversion_action_name text,
    conversions double precision DEFAULT 0 NOT NULL,
    conversions_value double precision DEFAULT 0 NOT NULL,
    all_conversions double precision DEFAULT 0 NOT NULL,
    window_start text NOT NULL,
    window_end text NOT NULL,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE ads_change_events (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    event_key text NOT NULL,
    changed_at timestamp with time zone NOT NULL,
    actor_email text,
    actor_kind text DEFAULT 'unknown'::text NOT NULL,
    actor_internal boolean,
    client_type text,
    resource_type text,
    operation text,
    changed_fields text,
    campaign_id text,
    ad_group_id text,
    old_resource_json text,
    new_resource_json text,
    captured_at timestamp with time zone DEFAULT now() NOT NULL,
    change_resource_name text
);
CREATE TABLE ads_change_scans (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    covered_from text NOT NULL,
    covered_to text NOT NULL,
    last_scan_at timestamp with time zone DEFAULT now() NOT NULL,
    ok boolean DEFAULT true NOT NULL,
    note text
);
CREATE TABLE ads_click_map (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    gclid text NOT NULL,
    click_date text NOT NULL,
    campaign_id text NOT NULL,
    ad_group_id text,
    criterion_id text,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE ads_click_scans (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    covered_from text NOT NULL,
    covered_to text NOT NULL,
    last_scan_at timestamp with time zone DEFAULT now() NOT NULL,
    ok boolean DEFAULT true NOT NULL,
    days_read integer DEFAULT 0 NOT NULL,
    clicks_kept integer DEFAULT 0 NOT NULL,
    note text
);
CREATE TABLE ads_collection_runs (
    id text NOT NULL,
    run_id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    started_at timestamp with time zone NOT NULL,
    finished_at timestamp with time zone,
    status text NOT NULL,
    parts_json text,
    note text
);
CREATE TABLE ads_daily_metrics (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    campaign_id text NOT NULL,
    campaign_name text,
    metric_date text NOT NULL,
    impressions bigint DEFAULT 0 NOT NULL,
    clicks bigint DEFAULT 0 NOT NULL,
    cost_micros bigint DEFAULT 0 NOT NULL,
    conversions double precision,
    synced_at timestamp with time zone DEFAULT now() NOT NULL,
    conversions_by_conv_date double precision,
    conversion_value double precision,
    conversion_value_by_conv_date double precision
);
CREATE TABLE ads_daily_scans (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    covered_from text NOT NULL,
    covered_to text NOT NULL,
    last_scan_at timestamp with time zone DEFAULT now() NOT NULL,
    ok boolean DEFAULT true NOT NULL,
    rows_read integer DEFAULT 0 NOT NULL,
    note text
);
CREATE TABLE ads_finding_events (
    id text NOT NULL,
    finding_id text NOT NULL,
    action text NOT NULL,
    actor text NOT NULL,
    note text,
    detail_json text,
    at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE ads_findings (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    entity_type text NOT NULL,
    entity_id text NOT NULL,
    entity_name text,
    finding_type text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    severity text DEFAULT 'medium'::text NOT NULL,
    risk_level text DEFAULT 'low'::text NOT NULL,
    applicability text DEFAULT 'vendor'::text NOT NULL,
    title text NOT NULL,
    summary text,
    evidence_json text,
    evidence_hash text,
    window_start text,
    window_end text,
    est_impact_cents integer,
    impact_unit text DEFAULT 'usd_month'::text,
    impact_assumption text,
    change_payload_json text,
    guard_note text,
    ruleset_version integer DEFAULT 1 NOT NULL,
    narrative_engine text DEFAULT 'rules'::text NOT NULL,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    times_seen integer DEFAULT 1 NOT NULL,
    proposed_at timestamp with time zone,
    approved_by text,
    approved_at timestamp with time zone,
    applied_by text,
    applied_at timestamp with time zone,
    applied_result_json text,
    rollback_json text,
    before_metrics_json text,
    verify_at_14 timestamp with time zone,
    verify_at_28 timestamp with time zone,
    outcomes_json text,
    dismissed_by text,
    dismissed_at timestamp with time zone,
    dismissed_reason text,
    reverted_by text,
    reverted_at timestamp with time zone,
    brief_id text,
    task_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    rank_cents integer,
    rank_basis text,
    rank_why text,
    vendor_verdict text,
    vendor_reason text,
    vendor_said_at timestamp with time zone,
    vendor_said_by text,
    vendor_task_id text
);
CREATE TABLE ads_geo_windows (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    campaign_id text NOT NULL,
    country_id text NOT NULL,
    location_id text DEFAULT ''::text NOT NULL,
    targeting_location boolean,
    impressions bigint DEFAULT 0 NOT NULL,
    clicks bigint DEFAULT 0 NOT NULL,
    cost_micros bigint DEFAULT 0 NOT NULL,
    conversions double precision,
    window_start text NOT NULL,
    window_end text NOT NULL,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE ads_google_rec_scans (
    platform text NOT NULL,
    account_id text NOT NULL,
    client_id text NOT NULL,
    last_scan_at timestamp with time zone DEFAULT now() NOT NULL,
    ok boolean NOT NULL,
    live_count integer,
    whole boolean,
    detail_ok boolean,
    note text
);
CREATE TABLE ads_google_recs (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    rec_type text NOT NULL,
    resource_name text NOT NULL,
    campaign_id text,
    campaign_name text,
    ad_group_id text,
    budget_id text,
    dismissed_in_google boolean,
    impact_json text,
    detail_json text,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    closed_at timestamp with time zone,
    closed_why text
);
CREATE TABLE ads_keyword_metric_scans (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    part text NOT NULL,
    window_start text NOT NULL,
    window_end text NOT NULL,
    last_scan_at timestamp with time zone DEFAULT now() NOT NULL,
    ok boolean DEFAULT true NOT NULL,
    rows_read integer DEFAULT 0 NOT NULL,
    note text
);
CREATE TABLE ads_keyword_metrics (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    campaign_id text NOT NULL,
    ad_group_id text NOT NULL,
    criterion_id text NOT NULL,
    entity_id text NOT NULL,
    keyword_text text,
    match_type text,
    window_start text NOT NULL,
    window_end text NOT NULL,
    impressions bigint DEFAULT 0 NOT NULL,
    clicks bigint DEFAULT 0 NOT NULL,
    cost_micros bigint DEFAULT 0 NOT NULL,
    conversions double precision,
    synced_at timestamp with time zone DEFAULT now() NOT NULL,
    search_impression_share double precision,
    search_rank_lost_is double precision,
    search_budget_lost_is double precision
);
CREATE TABLE ads_keyword_quality (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    campaign_id text NOT NULL,
    ad_group_id text NOT NULL,
    criterion_id text NOT NULL,
    entity_id text NOT NULL,
    keyword_text text,
    match_type text,
    quality_score integer,
    expected_ctr text,
    ad_relevance text,
    landing_page text,
    first_page_cpc_micros bigint,
    top_of_page_cpc_micros bigint,
    window_start text NOT NULL,
    window_end text NOT NULL,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE ads_optimization_scores (
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    scope text NOT NULL,
    campaign_id text DEFAULT ''::text NOT NULL,
    campaign_name text,
    score double precision,
    lost_budget_share double precision,
    lost_rank_share double precision,
    read_on date NOT NULL,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE ads_search_term_days (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    campaign_id text NOT NULL,
    campaign_name text DEFAULT ''::text NOT NULL,
    ad_group_id text NOT NULL,
    ad_group_name text DEFAULT ''::text NOT NULL,
    term text NOT NULL,
    matched_keyword text DEFAULT ''::text NOT NULL,
    match_type text DEFAULT ''::text NOT NULL,
    day text NOT NULL,
    impressions bigint DEFAULT 0 NOT NULL,
    clicks bigint DEFAULT 0 NOT NULL,
    cost_micros bigint DEFAULT 0 NOT NULL,
    conversions double precision,
    conversions_value double precision,
    impression_share double precision,
    synced_at timestamp with time zone DEFAULT now() NOT NULL,
    term_status text
);
CREATE TABLE ads_search_term_scans (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    covered_from text,
    covered_to text,
    last_scan_at timestamp with time zone DEFAULT now() NOT NULL,
    ok boolean DEFAULT true NOT NULL,
    rows_read integer DEFAULT 0 NOT NULL,
    note text
);
CREATE TABLE ads_segment_days (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    campaign_id text NOT NULL,
    metric_date text NOT NULL,
    segment_kind text NOT NULL,
    segment_value text NOT NULL,
    impressions bigint DEFAULT 0 NOT NULL,
    clicks bigint DEFAULT 0 NOT NULL,
    cost_micros bigint DEFAULT 0 NOT NULL,
    conversions double precision,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE ads_serving_scans (
    platform text NOT NULL,
    account_id text NOT NULL,
    client_id text NOT NULL,
    part text NOT NULL,
    read_on text NOT NULL,
    last_scan_at timestamp with time zone DEFAULT now() NOT NULL,
    ok boolean NOT NULL,
    rows_read integer,
    note text
);
CREATE TABLE ads_serving_status (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    entity_kind text NOT NULL,
    entity_id text NOT NULL,
    campaign_id text,
    parent_id text,
    name text,
    match_type text,
    channel_type text,
    status text,
    primary_status text,
    primary_status_reasons text,
    approval_status text,
    review_status text,
    policy_topics text,
    ad_strength text,
    cpc_bid_micros bigint,
    effective_cpc_bid_micros bigint,
    read_on text NOT NULL,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE ads_share_days (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    campaign_id text NOT NULL,
    campaign_name text,
    metric_date text NOT NULL,
    impression_share double precision,
    impression_share_bound text,
    budget_lost_share double precision,
    budget_lost_share_bound text,
    rank_lost_share double precision,
    rank_lost_share_bound text,
    top_share double precision,
    top_share_bound text,
    abs_top_share double precision,
    abs_top_share_bound text,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE ads_share_scans (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    part text NOT NULL,
    covered_from text NOT NULL,
    covered_to text NOT NULL,
    last_scan_at timestamp with time zone DEFAULT now() NOT NULL,
    ok boolean DEFAULT true NOT NULL,
    rows_read integer DEFAULT 0 NOT NULL,
    note text
);
CREATE TABLE ads_structure_entities (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    entity_kind text NOT NULL,
    entity_id text NOT NULL,
    parent_id text,
    campaign_id text,
    name text,
    status text,
    content_hash text NOT NULL,
    attrs_json text,
    valid_from text NOT NULL,
    valid_to text,
    last_seen_on text NOT NULL,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE ads_structure_scans (
    id text NOT NULL,
    client_id text NOT NULL,
    platform text NOT NULL,
    account_id text NOT NULL,
    snapshot_on text NOT NULL,
    taken_at timestamp with time zone DEFAULT now() NOT NULL,
    entities_read integer DEFAULT 0 NOT NULL,
    entities_opened integer DEFAULT 0 NOT NULL,
    entities_changed integer DEFAULT 0 NOT NULL,
    entities_closed integer DEFAULT 0 NOT NULL,
    entities_unchanged integer DEFAULT 0 NOT NULL,
    unrecognised_enums integer DEFAULT 0 NOT NULL,
    ok boolean DEFAULT true NOT NULL,
    note text
);
CREATE TABLE app_settings (
    key text NOT NULL,
    value text NOT NULL
);
CREATE TABLE automation_actor_events (
    id text NOT NULL,
    actor_id text NOT NULL,
    action text NOT NULL,
    by text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    reason text,
    detail_json text
);
CREATE TABLE automation_actors (
    id text NOT NULL,
    role text DEFAULT 'automation'::text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    permissions_json text DEFAULT '[]'::text NOT NULL,
    granted_by text,
    granted_at timestamp with time zone,
    reason text,
    created_at timestamp with time zone DEFAULT now()
);
CREATE TABLE client_services (
    id text NOT NULL,
    client_id text NOT NULL,
    name text NOT NULL,
    note text,
    source text DEFAULT 'typed'::text NOT NULL,
    derived_from text,
    sort_order integer DEFAULT 0 NOT NULL,
    confirmed_at timestamp with time zone,
    confirmed_by text,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    stance text DEFAULT 'offers'::text NOT NULL,
    category text
);
CREATE TABLE client_targets (
    id text NOT NULL,
    client_id text NOT NULL,
    month text NOT NULL,
    revenue_target_cents integer DEFAULT 0,
    lead_target integer DEFAULT 0,
    cpl_ceiling_cents integer DEFAULT 0,
    ad_budget_cents integer DEFAULT 0,
    organic_sessions_target integer DEFAULT 0,
    deal_target integer DEFAULT 0,
    phase text
);
CREATE TABLE clients (
    id text NOT NULL,
    name text NOT NULL,
    archetype text NOT NULL,
    status text NOT NULL,
    am_owner text NOT NULL,
    exec_sponsor text,
    contract_start text,
    contract_end text,
    monthly_retainer_cents integer DEFAULT 0,
    ppl_rate_cents integer,
    ppl_cap_count integer,
    primary_contact text,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    drive_folder_url text,
    web_ops_add_on boolean DEFAULT false NOT NULL,
    web_ops_add_on_since text,
    standing_hours_per_month integer DEFAULT 0,
    avg_deal_value_cents integer,
    annual_value_target_cents integer,
    growth_goal_mrr_cents integer,
    customer_value_cents integer,
    concerns_note text,
    primary_contact_phone text,
    concerns_severity text DEFAULT 'none'::text NOT NULL,
    primary_contact_email text,
    seo_domain text,
    brand_name text,
    seo_location text,
    web_ops_site_id text,
    feedback_sla_business_days integer DEFAULT 2 NOT NULL,
    slack_channel_id text,
    module_ads boolean DEFAULT false NOT NULL,
    module_seo boolean DEFAULT false NOT NULL,
    module_aeo boolean DEFAULT false NOT NULL,
    module_revenue_roi boolean DEFAULT false NOT NULL,
    web_ops_tier text,
    web_ops_hosting_included boolean DEFAULT true NOT NULL,
    web_ops_tools text,
    task_code_prefix text,
    is_internal boolean DEFAULT false NOT NULL,
    revenue_model text,
    close_rate_pct double precision,
    aliases text,
    revenue_basis_note text,
    customer_value_source text,
    baseline_backfill_at timestamp with time zone,
    launch_completed_at timestamp with time zone,
    ads_write_authority text,
    ads_write_authority_note text,
    ads_write_authority_by text,
    ads_write_authority_at timestamp with time zone,
    ads_access_level text,
    ads_access_level_by text,
    ads_access_level_at timestamp with time zone,
    site_platform text,
    site_platform_note text,
    site_access_route text,
    dns_contact text,
    ads_protected_terms text,
    offboard_cause text,
    offboard_reason text,
    offboard_completed_at timestamp with time zone,
    close_rate_unknown_at timestamp with time zone,
    close_rate_unknown_by text,
    close_rate_unknown_note text,
    outcome_source text,
    crm_name text,
    outcome_source_note text,
    outcome_source_by text,
    outcome_source_at timestamp with time zone,
    production_mgmt_in_scope boolean,
    production_mgmt_answered_at timestamp with time zone,
    production_mgmt_answered_by text,
    production_mgmt_note text,
    monthly_retainer_unknown_at timestamp with time zone,
    monthly_retainer_unknown_by text,
    monthly_retainer_unknown_note text,
    customer_value_unknown_at timestamp with time zone,
    customer_value_unknown_by text,
    customer_value_unknown_note text,
    monthly_hours_budget double precision,
    monthly_hours_budget_by text,
    monthly_hours_budget_at timestamp with time zone,
    monthly_hours_budget_note text,
    monthly_hours_budget_unknown_at timestamp with time zone,
    monthly_hours_budget_unknown_by text,
    monthly_hours_budget_unknown_note text,
    sub_insurance_flow_down boolean,
    sub_insurance_flow_down_at timestamp with time zone,
    sub_insurance_flow_down_by text,
    sub_insurance_flow_down_note text,
    services_confirmed_at timestamp with time zone,
    services_confirmed_by text,
    ads_vendor_id text,
    ads_vendor_set_at timestamp with time zone,
    ads_vendor_set_by text,
    revenue_view_default text,
    content_remind_enabled boolean DEFAULT false NOT NULL,
    content_remind_set_at timestamp with time zone,
    content_remind_set_by text,
    content_remind_blocked_told_at timestamp with time zone,
    content_pause_at timestamp with time zone,
    content_pause_until text,
    content_pause_reason text,
    content_pause_by text,
    content_channel_told_kind text,
    content_channel_told_at timestamp with time zone,
    booking_url text,
    ads_competitor_terms text,
    engagement_kinds text[],
    engagement_kinds_set_at timestamp with time zone,
    engagement_kinds_set_by text,
    target_launch_date text,
    outcome_fee_window_start text,
    outcome_fee_window_end text,
    outcome_fee_note text,
    outcome_fee_set_by text,
    outcome_fee_set_at timestamp with time zone,
    outcome_fee_expected_note text,
    outcome_fee_expected_note_by text,
    outcome_fee_expected_note_at timestamp with time zone,
    service_scope_json text,
    airtable_url text,
    web_ops_agreed_monthly_cents integer,
    web_ops_cadence text,
    web_ops_private_cents integer,
    web_ops_agreed_at text,
    web_ops_agreed_by text,
    healthcare boolean DEFAULT false NOT NULL,
    account_lead text,
    account_lead_since text,
    save_by text,
    save_on text,
    save_monthly_fee_cents integer,
    save_recorded_by text,
    save_recorded_at timestamp with time zone,
    budget_raise_consent text,
    budget_raise_consent_cap_pct integer,
    budget_raise_consent_source text,
    budget_raise_consent_note text,
    budget_raise_consent_by text,
    budget_raise_consent_at timestamp with time zone,
    budget_raise_consent_withdrawn_at timestamp with time zone,
    budget_raise_consent_withdrawn_by text,
    budget_raise_auto text,
    budget_raise_auto_source text,
    budget_raise_auto_note text,
    budget_raise_auto_by text,
    budget_raise_auto_at timestamp with time zone,
    budget_raise_auto_withdrawn_at timestamp with time zone,
    budget_raise_auto_withdrawn_by text,
    budget_raise_auto_target_roas double precision,
    budget_raise_client_ceiling_cents integer
);
CREATE TABLE connector_mappings (
    id text NOT NULL,
    client_id text NOT NULL,
    source text NOT NULL,
    external_id text,
    enabled boolean DEFAULT false NOT NULL,
    notes text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE contacts (
    id text NOT NULL,
    company_id text,
    name text NOT NULL,
    email text,
    phone text,
    title text,
    hubspot_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    contact_type text,
    lifecycle_stage text,
    lead_status text,
    original_source text,
    last_contacted_at timestamp with time zone,
    first_touch_url text,
    alt_emails text,
    is_evangelist boolean DEFAULT false NOT NULL,
    account_role text,
    darci_role text,
    owner_name text,
    last_inbound_at timestamp with time zone,
    last_outbound_at timestamp with time zone,
    last_meeting_at timestamp with time zone,
    last_activity_at timestamp with time zone,
    waiting_on text,
    waiting_since timestamp with time zone,
    engagement_updated_at timestamp with time zone,
    next_step text,
    next_step_due text,
    expected_value_cents integer,
    junk_verdict text,
    junk_reason text,
    junk_reviewed_by text,
    junk_reviewed_at timestamp with time zone,
    heard_from text,
    heard_detail text,
    heard_set_by text,
    heard_set_at timestamp with time zone,
    source_data_1 text,
    source_data_2 text,
    do_not_email boolean DEFAULT false NOT NULL,
    do_not_email_reason text,
    do_not_email_at timestamp with time zone,
    newsletter_opt_in_at timestamp with time zone,
    newsletter_opt_in_page text,
    newsletter_opt_in_text text,
    rejoin_requested_at timestamp with time zone,
    loops_relationship text,
    loops_synced_at timestamp with time zone,
    loops_sync_error text,
    services_needed text,
    gclid text,
    gbraid text,
    wbraid text,
    click_id_at timestamp with time zone,
    fbclid text,
    first_touch_referrer text,
    contact_key text,
    agent_memo text
);
CREATE TABLE ctm_calls (
    id text NOT NULL,
    client_id text NOT NULL,
    ctm_call_id text NOT NULL,
    called_at timestamp with time zone NOT NULL,
    tracking_source text,
    tracking_label text,
    status text,
    talk_seconds integer,
    ring_seconds integer,
    duration_seconds integer,
    direction text,
    city text,
    state text,
    gclid text,
    utm_source text,
    utm_medium text,
    utm_campaign text,
    device text,
    tags_google_ads_conversion boolean,
    tags_repeat boolean,
    caller_hash text,
    read_at timestamp with time zone DEFAULT now() NOT NULL,
    keyword text,
    line_id text,
    line_source text
);
CREATE TABLE deals (
    id text NOT NULL,
    name text NOT NULL,
    company_id text,
    contact_id text,
    stage text DEFAULT 'Qualified to buy'::text NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    amount_cents integer DEFAULT 0 NOT NULL,
    close_date text,
    owner_name text,
    source text,
    notes text,
    hubspot_id text,
    sort_order integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    closed_at timestamp with time zone,
    deal_type text,
    priority text,
    forecast_category text,
    closed_lost_reason text,
    services_included text,
    billing_structure text,
    deal_score integer,
    last_contacted_at timestamp with time zone,
    stage_entered_at timestamp with time zone DEFAULT now() NOT NULL,
    one_time_amount_cents integer,
    monthly_retainer_cents integer,
    retainer_term_months integer,
    unbilled_dismissed_at timestamp with time zone,
    unbilled_dismissed_by text,
    referred_by_contact_id text,
    next_step text,
    next_step_due text,
    deleted_at timestamp with time zone,
    deleted_by text,
    delete_reason text,
    excluded_pipeline text,
    pipeline_set_at timestamp with time zone,
    pipeline_set_by text,
    referred_by_set_at timestamp with time zone,
    referred_by_set_by text,
    billing_start_date text,
    billing_start_set_at timestamp with time zone,
    billing_start_set_by text,
    revisit_on text,
    revisit_step integer,
    revisit_set_by text,
    revisit_set_at timestamp with time zone,
    source_data_1 text,
    source_data_2 text,
    credit_kind text,
    credit_kind_set_by text,
    credit_kind_set_at timestamp with time zone
);
CREATE TABLE gsc_query_month (
    client_id text NOT NULL,
    site_url text NOT NULL,
    month date NOT NULL,
    query text NOT NULL,
    clicks integer,
    impressions integer,
    ctr double precision,
    "position" double precision,
    synced_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE job_heartbeats (
    job text NOT NULL,
    ran_at timestamp with time zone DEFAULT now() NOT NULL,
    ok boolean DEFAULT true NOT NULL,
    note text,
    sla_hours double precision,
    alerted_at timestamp with time zone
);
CREATE TABLE metric_snapshots (
    id integer NOT NULL,
    client_id text NOT NULL,
    source text NOT NULL,
    metric_key text NOT NULL,
    value_numeric double precision,
    value_text text,
    period_start timestamp with time zone,
    period_end timestamp with time zone,
    data_state text NOT NULL,
    error_message text,
    synced_at timestamp with time zone DEFAULT now() NOT NULL,
    external_id text
);
CREATE TABLE lead_attributions (
    id text NOT NULL,
    client_id text NOT NULL,
    client_slug text NOT NULL,
    crm text NOT NULL,
    record_type text NOT NULL,
    record_id text NOT NULL,
    record_name text,
    record_created_on text,
    source_value text,
    bucket text DEFAULT 'unknown'::text NOT NULL,
    match_method text,
    web_inquiry_id text,
    web_inquiry_at text,
    gclid text,
    stage text DEFAULT 'open'::text NOT NULL,
    won_on text,
    value_cents integer,
    is_sample boolean DEFAULT false NOT NULL,
    synced_at timestamp with time zone DEFAULT now() NOT NULL,
    sample_suspect boolean DEFAULT false NOT NULL,
    sample_reason text
);
CREATE SEQUENCE metric_snapshots_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;
ALTER SEQUENCE metric_snapshots_id_seq OWNED BY metric_snapshots.id;
CREATE TABLE offline_conversion_uploads (
    id text NOT NULL,
    client_slug text NOT NULL,
    gclid text NOT NULL,
    conversion_action text NOT NULL,
    admission_date text NOT NULL,
    value_cents integer,
    matched_by text,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE research_requests (
    id text NOT NULL,
    kind text NOT NULL,
    query text NOT NULL,
    location_name text DEFAULT 'United States'::text NOT NULL,
    language_name text DEFAULT 'English'::text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    result_json text,
    error text,
    requested_by text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    target text,
    client_id text,
    params_json text,
    estimated_cost_usd double precision,
    cost_usd double precision
);
CREATE TABLE seo_page_facts (
    id text NOT NULL,
    client_id text NOT NULL,
    url text NOT NULL,
    final_url text,
    found_by text NOT NULL,
    state text NOT NULL,
    status_code integer,
    error text,
    fetched_at timestamp with time zone DEFAULT now() NOT NULL,
    title text,
    meta_description text,
    h1 text,
    h1_count integer,
    outline_json text,
    word_count integer,
    canonical text,
    noindex boolean,
    schema_types_json text,
    in_links integer,
    out_links integer,
    pages_read integer,
    phrases_json text,
    phrases_checked integer
);
CREATE TABLE seo_targets (
    id text NOT NULL,
    client_id text NOT NULL,
    keyword text NOT NULL,
    scope text DEFAULT 'national'::text NOT NULL,
    location_name text,
    device text DEFAULT 'desktop'::text NOT NULL,
    tag text,
    report_status text DEFAULT 'core'::text NOT NULL,
    notes text,
    active boolean DEFAULT true NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
CREATE TABLE web_inquiries (
    id text NOT NULL,
    client_slug text NOT NULL,
    first_name text,
    last_name text,
    email text,
    phone text,
    dob text,
    gclid text,
    utm_source text,
    utm_medium text,
    utm_campaign text,
    utm_content text,
    utm_term text,
    raw_json text,
    submitted_at timestamp with time zone DEFAULT now() NOT NULL,
    form_name text,
    page_url text,
    external_id text,
    status text DEFAULT 'new'::text NOT NULL,
    status_updated_at timestamp with time zone,
    status_updated_by text,
    heard_from text,
    heard_detail text,
    heard_item_id text,
    heard_set_by text,
    heard_set_at timestamp with time zone,
    call_status text,
    call_direction text,
    call_talk_seconds integer,
    call_ring_seconds integer,
    call_duration_seconds integer,
    call_tracking_label text,
    call_repeat_count integer,
    call_folded_ids text[],
    call_tag_repeat boolean,
    call_tag_ads_conversion boolean,
    call_menu_key text,
    call_menu_path text,
    intake_reason text,
    intake_reason_source text
);
ALTER TABLE ONLY metric_snapshots ALTER COLUMN id SET DEFAULT nextval('metric_snapshots_id_seq'::regclass);
ALTER TABLE ONLY ads_audit_runs
    ADD CONSTRAINT ads_audit_runs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_autonomy_decisions
    ADD CONSTRAINT ads_autonomy_decisions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_autonomy_switches
    ADD CONSTRAINT ads_autonomy_switches_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_campaign_conversion_actions
    ADD CONSTRAINT ads_campaign_conversion_actions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_change_events
    ADD CONSTRAINT ads_change_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_change_scans
    ADD CONSTRAINT ads_change_scans_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_click_map
    ADD CONSTRAINT ads_click_map_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_click_scans
    ADD CONSTRAINT ads_click_scans_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_collection_runs
    ADD CONSTRAINT ads_collection_runs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_daily_metrics
    ADD CONSTRAINT ads_daily_metrics_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_daily_scans
    ADD CONSTRAINT ads_daily_scans_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_finding_events
    ADD CONSTRAINT ads_finding_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_findings
    ADD CONSTRAINT ads_findings_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_geo_windows
    ADD CONSTRAINT ads_geo_windows_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_google_rec_scans
    ADD CONSTRAINT ads_google_rec_scans_pkey PRIMARY KEY (platform, account_id);
ALTER TABLE ONLY ads_google_recs
    ADD CONSTRAINT ads_google_recs_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_keyword_metric_scans
    ADD CONSTRAINT ads_keyword_metric_scans_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_keyword_metrics
    ADD CONSTRAINT ads_keyword_metrics_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_keyword_quality
    ADD CONSTRAINT ads_keyword_quality_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_optimization_scores
    ADD CONSTRAINT ads_optimization_scores_pkey PRIMARY KEY (platform, account_id, scope, campaign_id, read_on);
ALTER TABLE ONLY ads_search_term_days
    ADD CONSTRAINT ads_search_term_days_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_search_term_scans
    ADD CONSTRAINT ads_search_term_scans_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_segment_days
    ADD CONSTRAINT ads_segment_days_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_serving_scans
    ADD CONSTRAINT ads_serving_scans_pkey PRIMARY KEY (platform, account_id, part);
ALTER TABLE ONLY ads_serving_status
    ADD CONSTRAINT ads_serving_status_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_share_days
    ADD CONSTRAINT ads_share_days_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_share_scans
    ADD CONSTRAINT ads_share_scans_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_structure_entities
    ADD CONSTRAINT ads_structure_entities_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ads_structure_scans
    ADD CONSTRAINT ads_structure_scans_pkey PRIMARY KEY (id);
ALTER TABLE ONLY app_settings
    ADD CONSTRAINT app_settings_pkey PRIMARY KEY (key);
ALTER TABLE ONLY automation_actor_events
    ADD CONSTRAINT automation_actor_events_pkey PRIMARY KEY (id);
ALTER TABLE ONLY automation_actors
    ADD CONSTRAINT automation_actors_pkey PRIMARY KEY (id);
ALTER TABLE ONLY client_services
    ADD CONSTRAINT client_services_pkey PRIMARY KEY (id);
ALTER TABLE ONLY client_targets
    ADD CONSTRAINT client_targets_pkey PRIMARY KEY (id);
ALTER TABLE ONLY clients
    ADD CONSTRAINT clients_pkey PRIMARY KEY (id);
ALTER TABLE ONLY connector_mappings
    ADD CONSTRAINT connector_mappings_pkey PRIMARY KEY (id);
ALTER TABLE ONLY contacts
    ADD CONSTRAINT contacts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY ctm_calls
    ADD CONSTRAINT ctm_calls_pkey PRIMARY KEY (id);
ALTER TABLE ONLY deals
    ADD CONSTRAINT deals_pkey PRIMARY KEY (id);
ALTER TABLE ONLY gsc_query_month
    ADD CONSTRAINT gsc_query_month_pkey PRIMARY KEY (client_id, month, query);
ALTER TABLE ONLY job_heartbeats
    ADD CONSTRAINT job_heartbeats_pkey PRIMARY KEY (job);
ALTER TABLE ONLY lead_attributions
    ADD CONSTRAINT lead_attributions_pkey PRIMARY KEY (id);
ALTER TABLE ONLY metric_snapshots
    ADD CONSTRAINT metric_snapshots_pkey PRIMARY KEY (id);
ALTER TABLE ONLY offline_conversion_uploads
    ADD CONSTRAINT offline_conversion_uploads_pkey PRIMARY KEY (id);
ALTER TABLE ONLY research_requests
    ADD CONSTRAINT research_requests_pkey PRIMARY KEY (id);
ALTER TABLE ONLY seo_page_facts
    ADD CONSTRAINT seo_page_facts_pkey PRIMARY KEY (id);
ALTER TABLE ONLY seo_targets
    ADD CONSTRAINT seo_targets_pkey PRIMARY KEY (id);
ALTER TABLE ONLY web_inquiries
    ADD CONSTRAINT web_inquiries_pkey PRIMARY KEY (id);
CREATE UNIQUE INDEX client_services_client_name_unique ON client_services USING btree (client_id, name);
CREATE UNIQUE INDEX connector_mappings_client_source_unique ON connector_mappings USING btree (client_id, source);
CREATE UNIQUE INDEX contacts_hubspot_id_key ON contacts USING btree (hubspot_id);
CREATE UNIQUE INDEX deals_hubspot_id_key ON deals USING btree (hubspot_id);
CREATE INDEX idx_ads_audit_runs_account ON ads_audit_runs USING btree (platform, account_id, ran_at DESC);
CREATE INDEX idx_ads_audit_runs_client ON ads_audit_runs USING btree (client_id, ran_at DESC);
CREATE INDEX idx_ads_autonomy_decisions_client ON ads_autonomy_decisions USING btree (client_id, decided_at DESC);
CREATE INDEX idx_ads_campaign_conv_actions_client ON ads_campaign_conversion_actions USING btree (client_id, window_end);
CREATE INDEX idx_ads_change_events_client ON ads_change_events USING btree (client_id, changed_at);
CREATE INDEX idx_ads_change_events_entity ON ads_change_events USING btree (account_id, campaign_id, changed_at);
CREATE INDEX idx_ads_click_map_client ON ads_click_map USING btree (client_id, click_date);
CREATE INDEX idx_ads_collection_runs_account ON ads_collection_runs USING btree (platform, account_id, started_at DESC);
CREATE INDEX idx_ads_daily_metrics_client ON ads_daily_metrics USING btree (client_id, metric_date);
CREATE INDEX idx_ads_finding_events_finding ON ads_finding_events USING btree (finding_id, at);
CREATE INDEX idx_ads_findings_client ON ads_findings USING btree (client_id, status);
CREATE INDEX idx_ads_findings_rank ON ads_findings USING btree (client_id, rank_cents);
CREATE INDEX idx_ads_findings_status ON ads_findings USING btree (status, last_seen_at);
CREATE INDEX idx_ads_geo_windows_client ON ads_geo_windows USING btree (client_id, window_end);
CREATE INDEX idx_ads_google_recs_account ON ads_google_recs USING btree (platform, account_id, closed_at);
CREATE INDEX idx_ads_google_recs_client ON ads_google_recs USING btree (client_id, closed_at);
CREATE INDEX idx_ads_keyword_metrics_client ON ads_keyword_metrics USING btree (client_id, window_end);
CREATE INDEX idx_ads_keyword_quality_client ON ads_keyword_quality USING btree (client_id, window_end);
CREATE INDEX idx_ads_opt_scores_client ON ads_optimization_scores USING btree (client_id, read_on);
CREATE INDEX idx_ads_search_term_days_client ON ads_search_term_days USING btree (client_id, day);
CREATE INDEX idx_ads_segment_days_client ON ads_segment_days USING btree (client_id, segment_kind, metric_date);
CREATE INDEX idx_ads_serving_status_client ON ads_serving_status USING btree (client_id, read_on);
CREATE INDEX idx_ads_share_days_client ON ads_share_days USING btree (client_id, metric_date);
CREATE INDEX idx_ads_structure_client ON ads_structure_entities USING btree (client_id, valid_from);
CREATE INDEX idx_ads_structure_live ON ads_structure_entities USING btree (platform, account_id, valid_to);
CREATE INDEX idx_ads_structure_point ON ads_structure_entities USING btree (account_id, entity_kind, valid_from, valid_to);
CREATE INDEX idx_ads_structure_scans_client ON ads_structure_scans USING btree (client_id, snapshot_on);
CREATE INDEX idx_client_services_client ON client_services USING btree (client_id, active);
CREATE INDEX idx_client_services_stance ON client_services USING btree (client_id, stance, active);
CREATE INDEX idx_contacts_company ON contacts USING btree (company_id);
CREATE INDEX idx_contacts_junk_verdict ON contacts USING btree (junk_verdict) WHERE (junk_verdict IS NOT NULL);
CREATE INDEX idx_contacts_waiting_on ON contacts USING btree (waiting_on, waiting_since);
CREATE INDEX idx_ctm_calls_called_at ON ctm_calls USING btree (client_id, called_at);
CREATE UNIQUE INDEX idx_ctm_calls_key ON ctm_calls USING btree (client_id, ctm_call_id);
CREATE INDEX idx_deals_company ON deals USING btree (company_id);
CREATE INDEX idx_deals_contact ON deals USING btree (contact_id);
CREATE INDEX idx_deals_deleted_at ON deals USING btree (deleted_at) WHERE (deleted_at IS NOT NULL);
CREATE INDEX idx_deals_excluded_pipeline ON deals USING btree (excluded_pipeline) WHERE (excluded_pipeline IS NOT NULL);
CREATE INDEX idx_deals_next_step_due ON deals USING btree (status, next_step_due);
CREATE INDEX idx_deals_referred_by ON deals USING btree (referred_by_contact_id) WHERE (referred_by_contact_id IS NOT NULL);
CREATE INDEX idx_deals_stage ON deals USING btree (stage, sort_order);
CREATE INDEX idx_gsc_query_month_client ON gsc_query_month USING btree (client_id, query);
CREATE INDEX idx_lead_attributions_client ON lead_attributions USING btree (client_id, stage);
CREATE INDEX idx_metric_snapshots_lookup ON metric_snapshots USING btree (client_id, source, metric_key, synced_at DESC);
CREATE INDEX idx_offline_conv_client ON offline_conversion_uploads USING btree (client_slug, uploaded_at);
CREATE INDEX idx_research_requests_client ON research_requests USING btree (client_id, created_at);
CREATE UNIQUE INDEX idx_seo_page_facts_client_url ON seo_page_facts USING btree (client_id, url);
CREATE INDEX idx_seo_targets_client ON seo_targets USING btree (client_id, active);
CREATE INDEX idx_web_inquiries_client ON web_inquiries USING btree (client_slug, submitted_at);
CREATE INDEX idx_web_inquiries_heard ON web_inquiries USING btree (client_slug, submitted_at) WHERE (heard_from IS NULL);
CREATE INDEX idx_web_inquiries_status ON web_inquiries USING btree (client_slug, status);
CREATE UNIQUE INDEX uq_ads_campaign_conv_actions_window ON ads_campaign_conversion_actions USING btree (platform, account_id, campaign_id, conversion_action_id, window_end);
CREATE UNIQUE INDEX uq_ads_change_events_key ON ads_change_events USING btree (platform, account_id, event_key);
CREATE UNIQUE INDEX uq_ads_change_scans_account ON ads_change_scans USING btree (platform, account_id);
CREATE UNIQUE INDEX uq_ads_click_map_click ON ads_click_map USING btree (platform, account_id, gclid);
CREATE UNIQUE INDEX uq_ads_click_scans_account ON ads_click_scans USING btree (platform, account_id);
CREATE UNIQUE INDEX uq_ads_daily_metrics_day ON ads_daily_metrics USING btree (platform, account_id, campaign_id, metric_date);
CREATE UNIQUE INDEX uq_ads_daily_scans_account ON ads_daily_scans USING btree (platform, account_id);
CREATE UNIQUE INDEX uq_ads_findings_key ON ads_findings USING btree (client_id, platform, account_id, entity_id, finding_type);
CREATE UNIQUE INDEX uq_ads_geo_windows_key ON ads_geo_windows USING btree (platform, account_id, campaign_id, country_id, location_id, window_end);
CREATE UNIQUE INDEX uq_ads_keyword_metric_scans_part ON ads_keyword_metric_scans USING btree (platform, account_id, part);
CREATE UNIQUE INDEX uq_ads_keyword_metrics_window ON ads_keyword_metrics USING btree (platform, account_id, ad_group_id, criterion_id, window_end);
CREATE UNIQUE INDEX uq_ads_keyword_quality_window ON ads_keyword_quality USING btree (platform, account_id, ad_group_id, criterion_id, window_end);
CREATE UNIQUE INDEX uq_ads_search_term_days_key ON ads_search_term_days USING btree (platform, account_id, campaign_id, ad_group_id, term, matched_keyword, match_type, day);
CREATE UNIQUE INDEX uq_ads_search_term_scans_account ON ads_search_term_scans USING btree (platform, account_id);
CREATE UNIQUE INDEX uq_ads_segment_days_key ON ads_segment_days USING btree (platform, account_id, campaign_id, metric_date, segment_kind, segment_value);
CREATE UNIQUE INDEX uq_ads_serving_status_key ON ads_serving_status USING btree (platform, account_id, entity_kind, entity_id, read_on);
CREATE UNIQUE INDEX uq_ads_share_days_day ON ads_share_days USING btree (platform, account_id, campaign_id, metric_date);
CREATE UNIQUE INDEX uq_ads_share_scans_part ON ads_share_scans USING btree (platform, account_id, part);
CREATE UNIQUE INDEX uq_ads_structure_entity_interval ON ads_structure_entities USING btree (platform, account_id, entity_kind, entity_id, valid_from);
CREATE UNIQUE INDEX uq_ads_structure_scan_day ON ads_structure_scans USING btree (platform, account_id, snapshot_on);
CREATE UNIQUE INDEX uq_lead_attributions_record ON lead_attributions USING btree (client_id, crm, record_type, record_id);
CREATE UNIQUE INDEX uq_metric_snapshots_external ON metric_snapshots USING btree (client_id, source, metric_key, external_id);
CREATE UNIQUE INDEX uq_offline_conv_identity ON offline_conversion_uploads USING btree (client_slug, gclid, admission_date);
CREATE UNIQUE INDEX uq_web_inquiries_external ON web_inquiries USING btree (client_slug, external_id) WHERE (external_id IS NOT NULL);
