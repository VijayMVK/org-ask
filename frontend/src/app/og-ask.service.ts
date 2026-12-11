import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';

export interface OgCitation {
  id: string;
  locationName: string;
  locationCode: string;
  country: string;
  region: string;
  reasonCode: string;
  reasonLabel: string;
  period: string;
  status: string;
  salesDiscrepancy: boolean;
  notes: string;
}

export interface AgentStep {
  step: number;
  tool: string;
  label: string;
}

export interface AgentVerification {
  verifiedCitations: number;
  droppedCitations: string[];
  unverifiedMentions: string[];
}

export interface AgentFollowUp {
  question: string;
  clarification: string;
}

export interface AskResponse {
  question: string;
  period: string | null;
  intents: string[];
  parseMode?: string;
  summary: string;
  citations: OgCitation[];
  appliedFilters: Record<string, unknown>;
  mode: string;
  queryType?: string;
  steps?: AgentStep[];
  verification?: AgentVerification | null;
  agentFallback?: string | null;
  agentModel?: string | null;
}

export interface OgRow extends OgCitation {
  year: number;
}

@Injectable({ providedIn: 'root' })
export class OgAskService {
  private readonly baseUrl = 'http://localhost:3001/api';

  constructor(private http: HttpClient) {}

  ask(
    question: string,
    period?: string,
    options: { agent?: boolean; followUp?: AgentFollowUp | null } = {}
  ): Observable<AskResponse> {
    return this.http.post<AskResponse>(`${this.baseUrl}/og/ask`, {
      question,
      period: period || undefined,
      agent: options.agent === true,
      followUp: options.followUp || undefined,
    });
  }

  loadRows(): Observable<{ count: number; rows: OgRow[] }> {
    return this.http.get<{ count: number; rows: OgRow[] }>(`${this.baseUrl}/og/rows`);
  }
}
