export interface AuthorPortrait {
  imageUrl: string;
  source: 'commons' | 'institutional' | 'personal' | 'github' | 'gravatar' | 'author';
  sourceUrl: string;
  credit: string;
  licenseUrl: string | null;
  usageBasis: 'explicit-license' | 'public-domain' | 'declared-profile' | 'author-permission';
  checkedAt: string;
  width: number | null;
  height: number | null;
  identityEvidence: 'orcid' | 'declared-profile' | 'wikidata' | 'authenticated-orcid';
}

export interface AuthorPortraitIdentity {
  id?: string;
  display_name?: string;
  orcid?: string | null;
  ids?: { orcid?: string | null; wikidata?: string; wikipedia?: string };
  last_known_institutions?: Array<{ ror?: string | null }>;
  affiliations?: Array<{ institution?: { ror?: string | null } }>;
}
