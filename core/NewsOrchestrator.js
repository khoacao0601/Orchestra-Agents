import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createNewsroomGraph } from '../langgraph/newsroomGraph.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_STATE_FILE = path.resolve(__dirname, '..', 'data', 'newsroom-state.json');

export class NewsOrchestrator {
  constructor(broadcastCallback = () => {}, options = {}) {
    this.broadcast = broadcastCallback;
    this.isRunning = false;
    this.pendingRun = null;
    this.stateFilePath = options.stateFilePath || DEFAULT_STATE_FILE;
    
    // Store latest published articles in memory for immediate reader rendering
    this.latestArticles = [];
    
    // Initial agent graph topology configuration for Admin drag-and-drop diagram
    this.agentTopology = {
      nodes: [
        { id: 'web_scout', name: 'Web Scout Agent', type: 'Scout', avatar: '🌐', x: 80, y: 150, active: true, color: '#3b82f6' },
        { id: 'region_filter', name: 'Region Filter Agent', type: 'Filter', avatar: '📍', x: 300, y: 150, active: true, color: '#10b981' },
        { id: 'topic_economy', name: 'Economy Specialist', type: 'Domain', avatar: '📊', x: 540, y: 50, active: true, color: '#f59e0b' },
        { id: 'topic_politics', name: 'Politics Specialist', type: 'Domain', avatar: '🏛️', x: 540, y: 170, active: true, color: '#8b5cf6' },
        { id: 'topic_weather', name: 'Weather Specialist', type: 'Domain', avatar: '🌤️', x: 540, y: 290, active: true, color: '#06b6d4' },
        { id: 'translator', name: 'Translator Agent', type: 'Localization', avatar: '🔤', x: 780, y: 170, active: true, color: '#ec4899' },
        { id: 'journalist_publisher', name: 'Journalist & Publisher', type: 'Publisher', avatar: '📰', x: 1020, y: 170, active: true, color: '#f43f5e' }
      ],
      connections: [
        { from: 'web_scout', to: 'region_filter' },
        { from: 'region_filter', to: 'topic_economy' },
        { from: 'region_filter', to: 'topic_politics' },
        { from: 'region_filter', to: 'topic_weather' },
        { from: 'topic_economy', to: 'translator' },
        { from: 'topic_politics', to: 'translator' },
        { from: 'topic_weather', to: 'translator' },
        { from: 'translator', to: 'journalist_publisher' }
      ]
    };

    this.loadState();
  }

  loadState() {
    try {
      if (!fs.existsSync(this.stateFilePath)) {
        return;
      }
      const raw = fs.readFileSync(this.stateFilePath, 'utf8');
      if (!raw.trim()) {
        return;
      }
      const saved = JSON.parse(raw);
      if (Array.isArray(saved.latestArticles)) {
        this.latestArticles = saved.latestArticles;
      }
      if (saved.agentTopology && Array.isArray(saved.agentTopology.nodes)) {
        this.agentTopology = saved.agentTopology;
      }
    } catch (err) {
      console.warn(`[NewsOrchestrator] Failed to load persisted state from ${this.stateFilePath}:`, err.message);
    }
  }

  saveState() {
    try {
      fs.mkdirSync(path.dirname(this.stateFilePath), { recursive: true });
      const payload = JSON.stringify(
        {
          latestArticles: this.latestArticles,
          agentTopology: this.agentTopology
        },
        null,
        2
      );
      fs.writeFileSync(this.stateFilePath, payload, 'utf8');
    } catch (err) {
      console.warn(`[NewsOrchestrator] Failed to save persisted state to ${this.stateFilePath}:`, err.message);
    }
  }

  log(data) {
    console.log(`[LangGraph ${data.agentName || 'SYSTEM'}]`, data.message);
    this.broadcast({
      type: 'agent_log',
      payload: data
    });
  }

  updateAgentState(agentId, status, data = null) {
    this.broadcast({
      type: 'agent_state_update',
      payload: {
        agentId,
        status, // 'idle' | 'thinking' | 'completed' | 'error'
        data
      }
    });
  }

  getTopology() {
    return this.agentTopology;
  }

  updateTopology(newTopology) {
    if (newTopology && newTopology.nodes) {
      this.agentTopology = newTopology;
      this.saveState();
      this.broadcast({
        type: 'topology_updated',
        payload: this.agentTopology
      });
    }
  }

  getLatestArticles() {
    return this.latestArticles;
  }

  async runNewsPipeline(params = {}) {
    if (this.isRunning) {
      if (!this.pendingRun) {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        this.pendingRun = { params, promise, resolve, reject };
      } else {
        this.pendingRun.params = params;
      }
      return this.pendingRun.promise;
    }

    this.isRunning = true;
    try {
      return await this._executePipeline(params);
    } finally {
      this._drainPendingRun();
    }
  }

  _drainPendingRun() {
    if (!this.pendingRun) {
      this.isRunning = false;
      return;
    }

    const next = this.pendingRun;
    this.pendingRun = null;

    this._executePipeline(next.params).then(
      (result) => {
        this._drainPendingRun();
        next.resolve(result);
      },
      (err) => {
        this._drainPendingRun();
        next.reject(err);
      }
    );
  }

  async _executePipeline({ topic = 'Global Breaking News Today', category = 'all', region = 'Global', language = 'en' } = {}) {
    this.broadcast({
      type: 'news_pipeline_started',
      payload: { topic, category, region, language, timestamp: new Date().toISOString() }
    });

    try {
      this.log({
        agentId: 'system',
        agentName: 'LangGraph Engine',
        status: 'dispatching',
        message: `Initializing LangGraph StateGraph pipeline for topic: "${topic}" [Region: ${region}, Language: ${language}]`
      });

      // Build & compile graph with real-time logger callbacks and current topology
      const graph = createNewsroomGraph(
        (logData) => this.log(logData),
        (agentId, status, payload) => this.updateAgentState(agentId, status, payload),
        this.agentTopology
      );

      // Invoke LangGraph execution
      const initialInput = {
        topic,
        targetCategory: category,
        targetRegion: region,
        targetLanguage: language
      };

      const finalState = await graph.invoke(initialInput);
      const publishedArticles = finalState.publishedArticles || [];

      // Store in memory and persist to disk
      this.latestArticles = publishedArticles;
      this.saveState();

      // Broadcast published articles to all connected clients (Reader Portal + Admin Dashboard)
      this.broadcast({
        type: 'news_published',
        payload: {
          articles: publishedArticles,
          topic,
          category,
          region,
          language,
          timestamp: new Date().toISOString()
        }
      });

      this.broadcast({
        type: 'news_pipeline_completed',
        payload: {
          totalArticles: publishedArticles.length,
          timestamp: new Date().toISOString()
        }
      });

      return publishedArticles;
    } catch (err) {
      this.log({
        agentId: 'system',
        agentName: 'LangGraph Engine',
        status: 'error',
        message: `Error executing LangGraph pipeline: ${err.message}`
      });
      this.broadcast({ type: 'news_pipeline_error', payload: err.message });
      throw err;
    }
  }
}
