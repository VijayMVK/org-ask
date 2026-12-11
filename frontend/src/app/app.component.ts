import { Component, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { AgentFollowUp, AskResponse, OgAskService, OgCitation, OgRow } from './og-ask.service';

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
})
export class AppComponent implements OnInit {
  title = 'Organic Growth — Ask (AI-014 POC)';

  question = '';
  period = '';
  loading = false;
  error = '';
  answer: AskResponse | null = null;
  rows: OgRow[] = [];
  filteredRows: OgRow[] = [];
  selectedId: string | null = null;
  agentMode = true;
  pendingClarification: AgentFollowUp | null = null;

  readonly examples = [
    'Show me all new concessions opened in Germany this year.',
    'Which operations were discontinued last year?',
    'Find all M&A-related changes in Europe.',
    'List locations Ready for Review with sales discrepancies in Switzerland.',
  ];

  readonly agentExamples = [
    'Compare new concessions in Germany vs Switzerland this year.',
    'Which country has the most sales discrepancies?',
    'Show the pending ones in Germany.',
    'Find Ready for Review rows with sales discrepancies and summarize what reviewers should check.',
  ];

  constructor(private ogAsk: OgAskService) {}

  ngOnInit(): void {
    this.ogAsk.loadRows().subscribe({
      next: (res) => {
        this.rows = res.rows;
        this.filteredRows = res.rows;
      },
      error: () => {
        this.error =
          'Cannot reach API at http://localhost:3001. Start the backend with: cd backend && npm start';
      },
    });
  }

  useExample(q: string): void {
    this.question = q;
    this.pendingClarification = null;
  }

  onAgentModeChange(): void {
    this.pendingClarification = null;
  }

  ask(): void {
    const q = this.question.trim();
    if (!q) return;

    const followUp = this.agentMode ? this.pendingClarification : null;
    this.loading = true;
    this.error = '';
    this.answer = null;
    this.selectedId = null;

    this.ogAsk.ask(q, this.period.trim() || undefined, { agent: this.agentMode, followUp }).subscribe({
      next: (res) => {
        this.answer = res;
        this.applyFiltersToGrid(res);
        this.loading = false;
        if (res.queryType === 'clarify') {
          this.pendingClarification = {
            question: followUp?.question || q,
            clarification: res.summary,
          };
          this.question = '';
        } else {
          this.pendingClarification = null;
        }
      },
      error: (err) => {
        this.loading = false;
        this.error = err?.error?.error || err?.message || 'Ask request failed';
      },
    });
  }

  applyFiltersToGrid(res: AskResponse): void {
    const ids = new Set(res.citations.map((c) => c.id));
    if (ids.size) {
      this.filteredRows = this.rows.filter((r) => ids.has(r.id));
    } else {
      this.filteredRows = this.rows;
    }
  }

  resetGrid(): void {
    this.filteredRows = this.rows;
    this.selectedId = null;
    this.answer = null;
    this.pendingClarification = null;
  }

  focusCitation(c: OgCitation): void {
    this.selectedId = c.id;
    const el = document.getElementById(`row-${c.id}`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}
