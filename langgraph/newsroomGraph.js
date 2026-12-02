import { StateGraph, START, END } from '@langchain/langgraph';
import { NewsroomStateAnnotation } from './newsroomState.js';
import { WebScoutAgent } from '../agents/WebScoutAgent.js';
import { RegionFilterAgent } from '../agents/RegionFilterAgent.js';
import { TopicSpecialistAgent } from '../agents/TopicSpecialistAgent.js';
import { TranslatorAgent } from '../agents/TranslatorAgent.js';
import { JournalistPublisherAgent } from '../agents/JournalistPublisherAgent.js';

/**
 * Check if a node is active in the optional topology configuration.
 * Defaults to true when topology is null or the node is not listed.
 * @param {object|null} topology
 * @param {string} nodeId
 * @returns {boolean}
 */
function isNodeActive(topology, nodeId) {
  if (!topology || !Array.isArray(topology.nodes)) {
    return true;
  }
  const node = topology.nodes.find((n) => n.id === nodeId);
  return node ? node.active !== false : true;
}

/**
 * Build and compile the LangGraph Newsroom StateGraph
 * @param {Function} broadcastLog Callback to stream agent logs real-time via WebSockets
 * @param {Function} updateAgentState Callback to stream agent node status updates
 * @param {object|null} topology Optional topology config with active/inactive node flags
 */
export function createNewsroomGraph(broadcastLog = () => {}, updateAgentState = () => {}, topology = null) {
  // Instantiating agents
  const scout = new WebScoutAgent();
  const regionFilter = new RegionFilterAgent();
  const economySpecialist = new TopicSpecialistAgent('economy');
  const politicsSpecialist = new TopicSpecialistAgent('politics');
  const weatherSpecialist = new TopicSpecialistAgent('weather');
  const translator = new TranslatorAgent();
  const publisher = new JournalistPublisherAgent();

  // Helper log emitter
  const logHelper = (logData) => {
    broadcastLog(logData);
  };

  // Node 1: Web Scout Node
  const webScoutNode = async (state) => {
    updateAgentState('web_scout', 'thinking');
    const rawArticles = await scout.scoutNews(state.topic, state.targetCategory, logHelper);
    updateAgentState('web_scout', 'completed', { count: rawArticles.length });
    return {
      rawArticles,
      activeNodes: { web_scout: 'completed' }
    };
  };

  // Node 2: Region Filter Node
  const regionFilterNode = async (state) => {
    updateAgentState('region_filter', 'thinking');
    const filteredArticles = await regionFilter.filterByRegion(state.rawArticles, state.targetRegion, logHelper);
    updateAgentState('region_filter', 'completed', { count: filteredArticles.length });
    return {
      filteredArticles,
      activeNodes: { region_filter: 'completed' }
    };
  };

  /**
   * Build a topic specialist node that filters by category without duplicating
   * all filteredArticles across specialists when targetCategory is 'all'.
   */
  const createSpecialistNode = (nodeId, insightKey, specialist, categoryPredicate) => async (state) => {
    updateAgentState(nodeId, 'thinking');
    const isAll = !state.targetCategory || state.targetCategory.toLowerCase() === 'all';
    const matchingArticles = state.filteredArticles.filter(categoryPredicate);
    const articlesToProcess = matchingArticles.length > 0
      ? matchingArticles
      : (isAll ? [] : state.filteredArticles);

    const analyzed = articlesToProcess.length > 0
      ? await specialist.analyzeArticles(articlesToProcess, logHelper)
      : [];

    updateAgentState(nodeId, 'completed', { count: analyzed.length });
    return {
      topicInsights: { [insightKey]: analyzed },
      activeNodes: { [nodeId]: 'completed' }
    };
  };

  // Node 3A: Economy Specialist Node
  const economyNode = createSpecialistNode(
    'topic_economy',
    'economy',
    economySpecialist,
    (a) => a.rawCategory?.toLowerCase().includes('econ')
  );

  // Node 3B: Politics Specialist Node
  const politicsNode = createSpecialistNode(
    'topic_politics',
    'politics',
    politicsSpecialist,
    (a) => a.rawCategory?.toLowerCase().includes('politic')
  );

  // Node 3C: Weather Specialist Node
  const weatherNode = createSpecialistNode(
    'topic_weather',
    'weather',
    weatherSpecialist,
    (a) => a.rawCategory?.toLowerCase().includes('weather') || a.rawCategory?.toLowerCase().includes('climate')
  );

  // Node 4: Translator Node
  const translatorNode = async (state) => {
    updateAgentState('translator', 'thinking');
    // Combine insights from all active topic nodes
    let allAnalyzed = [];
    if (state.topicInsights.economy) allAnalyzed.push(...state.topicInsights.economy);
    if (state.topicInsights.politics) allAnalyzed.push(...state.topicInsights.politics);
    if (state.topicInsights.weather) allAnalyzed.push(...state.topicInsights.weather);

    if (allAnalyzed.length === 0) {
      allAnalyzed = state.filteredArticles;
    }

    // Deduplicate by article id/title as a safeguard
    const seenIds = new Set();
    const seenTitles = new Set();
    allAnalyzed = allAnalyzed.filter((art) => {
      if (!art) return false;
      if (art.id && seenIds.has(art.id)) return false;
      if (art.title && seenTitles.has(art.title)) return false;
      if (art.id) seenIds.add(art.id);
      if (art.title) seenTitles.add(art.title);
      return true;
    });

    const translatedArticles = await translator.translateArticles(allAnalyzed, state.targetLanguage, logHelper);
    updateAgentState('translator', 'completed', { count: translatedArticles.length });
    return {
      translatedArticles,
      activeNodes: { translator: 'completed' }
    };
  };

  // Node 5: Journalist & Publisher Node
  const publisherNode = async (state) => {
    updateAgentState('journalist_publisher', 'thinking');
    const publishedArticles = await publisher.publishArticles(state.translatedArticles, state.topic, logHelper);
    updateAgentState('journalist_publisher', 'completed', { count: publishedArticles.length });
    return {
      publishedArticles,
      activeNodes: { journalist_publisher: 'completed' }
    };
  };

  // Build StateGraph
  const workflow = new StateGraph(NewsroomStateAnnotation)
    .addNode('webScout', webScoutNode)
    .addNode('regionFilter', regionFilterNode)
    .addNode('economySpecialist', economyNode)
    .addNode('politicsSpecialist', politicsNode)
    .addNode('weatherSpecialist', weatherNode)
    .addNode('translator', translatorNode)
    .addNode('publisher', publisherNode);

  // Define Edges
  workflow.addEdge(START, 'webScout');
  workflow.addEdge('webScout', 'regionFilter');

  // Conditional Edge routing based on target category and active topology nodes
  workflow.addConditionalEdges(
    'regionFilter',
    (state) => {
      const cat = (state.targetCategory || 'all').toLowerCase();
      const specialistMap = {
        economy: { graphNode: 'economySpecialist', topologyId: 'topic_economy' },
        politics: { graphNode: 'politicsSpecialist', topologyId: 'topic_politics' },
        weather: { graphNode: 'weatherSpecialist', topologyId: 'topic_weather' }
      };

      if (specialistMap[cat]) {
        const { graphNode, topologyId } = specialistMap[cat];
        return isNodeActive(topology, topologyId) ? graphNode : 'translator';
      }

      // When 'all', fan out in parallel to all active specialists
      const activeSpecialists = Object.values(specialistMap)
        .filter(({ topologyId }) => isNodeActive(topology, topologyId))
        .map(({ graphNode }) => graphNode);

      return activeSpecialists.length > 0 ? activeSpecialists : 'translator';
    },
    {
      economySpecialist: 'economySpecialist',
      politicsSpecialist: 'politicsSpecialist',
      weatherSpecialist: 'weatherSpecialist',
      translator: 'translator'
    }
  );

  // Fan-in all specialists directly to translator
  workflow.addEdge('economySpecialist', 'translator');
  workflow.addEdge('politicsSpecialist', 'translator');
  workflow.addEdge('weatherSpecialist', 'translator');
  workflow.addEdge('translator', 'publisher');
  workflow.addEdge('publisher', END);

  return workflow.compile();
}
