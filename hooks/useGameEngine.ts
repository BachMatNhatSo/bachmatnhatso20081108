import React, { useState, useEffect, useCallback } from 'react';
import { useSettings } from './useSettings';
import { WorldCreationState, GameState, GameTurn, CharacterStats, NPC, NPCUpdate, CharacterStat, CharacterStatUpdate, Skill, LustModeFlavor, ApiKeySource, NpcMindset, Ability, DestinyCompassMode } from '../types';
import * as storytellerService from '../services/GeminiStorytellerService';
import * as GameSaveService from '../services/GameSaveService';

/**
 * Converts an array of stat updates from the AI into the CharacterStats object format used by the game state.
 * @param updates - The array of stat update objects from the AI.
 * @returns A CharacterStats object.
 */
function convertStatUpdatesArrayToObject(updates: CharacterStatUpdate[]): CharacterStats {
    const statsObject: CharacterStats = {};
    if (!updates || !Array.isArray(updates)) {
        return statsObject;
    }
    for (const update of updates) {
        // The 'name' property from the update becomes the key.
        const { name, ...restOfStat } = update;
        if (name) {
            statsObject[name] = restOfStat;
        }
    }
    return statsObject;
}

/**
 * Merges two CharacterStats objects. Since V2 stats are atomic, this is a simple overwrite,
 * but the function structure is kept for merging entire collections.
 * @param baseStats The original stats object.
 * @param updates The object containing stat changes.
 * @returns A new CharacterStats object with the updates merged.
 */
function smartMergeStats(baseStats: CharacterStats, updates: CharacterStats): CharacterStats {
    const mergedStats = { ...baseStats };

    for (const statName in updates) {
        if (Object.prototype.hasOwnProperty.call(updates, statName)) {
            // With atomic V2 stats, we just overwrite the entire stat object.
            mergedStats[statName] = updates[statName];
        }
    }
    return mergedStats;
}


function applyNpcUpdates(currentNpcs: NPC[], updates: NPCUpdate[]): NPC[] {
    let newNpcList = [...currentNpcs];

    updates.forEach(update => {
        const index = newNpcList.findIndex(npc => npc.id === update.id);

        switch (update.action) {
            case 'CREATE':
                if (index === -1 && update.payload) {
                    const { stats: statsArray, ...otherPayload } = update.payload;
                    const statsObject = convertStatUpdatesArrayToObject(statsArray || []);
                    
                    const newNpc: NPC = {
                        id: update.id,
                        name: otherPayload.name || "Nhân vật không tên",
                        gender: otherPayload.gender || "Chưa rõ",
                        personality: otherPayload.personality || "Chưa rõ",
                        relationship: otherPayload.relationship || "Chưa rõ",
                        status: otherPayload.status || "Chưa có thông tin.",
                        lastInteractionSummary: otherPayload.lastInteractionSummary || "Chưa có tương tác.",
                        stats: Object.keys(statsObject).length > 0 ? statsObject : undefined,
                        isProtected: otherPayload.isProtected || false,
                        sortOrder: newNpcList.length,
                    };

                    newNpcList.push(newNpc);
                }
                break;
            case 'UPDATE':
                if (index !== -1 && update.payload) {
                    const existingNpc = newNpcList[index];
                    const { stats: newStatsArray, ...otherPayload } = update.payload;

                    const newStatChanges = convertStatUpdatesArrayToObject(newStatsArray || []);
                    
                    const updatedStats = smartMergeStats(existingNpc.stats || {}, newStatChanges);

                    const updatedNpc: NPC = {
                        ...existingNpc,
                        ...otherPayload,
                        stats: Object.keys(updatedStats).length > 0 ? updatedStats : undefined
                    };

                    // Data Integrity Check
                    if (!updatedNpc.personality) updatedNpc.personality = "Chưa rõ";
                    if (!updatedNpc.relationship) updatedNpc.relationship = "Chưa rõ";
                    if (!updatedNpc.status) updatedNpc.status = "Chưa có thông tin.";
                    if (!updatedNpc.lastInteractionSummary) updatedNpc.lastInteractionSummary = "Chưa có tương tác.";

                    newNpcList[index] = updatedNpc;
                }
                break;
            case 'DELETE':
                if (index !== -1) {
                    const npcToDelete = newNpcList[index];
                    if (npcToDelete.isProtected) {
                        break;
                    }
                     // Also delete any associated stats on the player
                    const npcName = npcToDelete.name;
                    // This part is tricky. If we delete NPC, should we delete player stats sourced from them?
                    // For now, let's just delete the NPC to avoid complexity. The user can request stat cleanup later.
                    newNpcList.splice(index, 1);
                }
                break;
        }
    });

    return newNpcList;
}

/**
 * Processes a single set of stats for duration decrements.
 */
function processSingleStatSet(currentStats: CharacterStats): CharacterStats {
    const newStats: CharacterStats = { ...currentStats };

    for (const key in newStats) {
        if (Object.prototype.hasOwnProperty.call(newStats, key)) {
            const stat = newStats[key];
            if (typeof stat.duration === 'number') {
                if (stat.duration <= 1) {
                    delete newStats[key]; // Stat expires
                } else {
                    newStats[key] = { ...stat, duration: stat.duration - 1 }; // Decrement duration
                }
            }
        }
    }
    
    return newStats;
}


function processEndOfTurnStatChanges(
    playerStats: CharacterStats,
    npcs: NPC[]
): { newPlayerStats: CharacterStats; newNpcs: NPC[] } {
    const newPlayerStats = processSingleStatSet(playerStats);
    
    const newNpcs = npcs.map(npc => {
        if (npc.stats) {
            return { ...npc, stats: processSingleStatSet(npc.stats) };
        }
        return npc;
    });

    return { newPlayerStats, newNpcs };
}


export function useGameEngine(
    initialData: WorldCreationState | GameState | null,
    settingsHook: ReturnType<typeof useSettings>
) {
    const [gameState, setGameState] = useState<GameState | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [lastTurnTokenCount, setLastTurnTokenCount] = useState(0);
    const [totalTokenCount, setTotalTokenCount] = useState(0);
    const [skillToLearn, setSkillToLearn] = useState<Skill | null>(null);
    const [npcToDelete, setNpcToDelete] = useState<NPC | null>(null);
    const [presentNpcIds, setPresentNpcIds] = useState<string[] | null>(null);
    const [recentlyUpdatedPlayerStats, setRecentlyUpdatedPlayerStats] = useState<Set<string>>(new Set());
    const [recentlyUpdatedNpcStats, setRecentlyUpdatedNpcStats] = useState<Map<string, Set<string>>>(new Map());
    
    const [skillToDelete, setSkillToDelete] = useState<Skill | null>(null);
    const [editingAbility, setEditingAbility] = useState<{ skillName: string; ability: Ability } | null>(null);

    const { geminiService, settings, rotateApiKey } = settingsHook;

    const handleApiError = (e: any, contextAction: string) => {
        console.error(`Lỗi trong '${contextAction}':`, e);
        if (settings.apiKeySource === ApiKeySource.CUSTOM && settings.customApiKeys.filter(k => k.trim() !== '').length > 1) {
            const oldKeyIndex = settings.currentApiKeyIndex;
            rotateApiKey();
            setError(`Khóa API (vị trí ${oldKeyIndex + 1}) đã gặp lỗi hoặc hết hạn mức. Đã tự động chuyển sang khóa tiếp theo. Vui lòng thử lại hành động của bạn.\n\nChi tiết lỗi: ${e.message}`);
        } else {
            setError(e.message || `AI gặp lỗi không xác định khi ${contextAction}.`);
        }
    };

    const initializeGame = useCallback(async () => {
        if (gameState && 'history' in gameState) return;
        if (!initialData) {
            setError("Không có dữ liệu để bắt đầu game.");
            setIsLoading(false);
            return;
        }
        setIsLoading(true);
        setError(null);
        setPresentNpcIds(null); 
        setRecentlyUpdatedPlayerStats(new Set());
        setRecentlyUpdatedNpcStats(new Map());
        
        if ('history' in initialData) {
            // --- DATA MIGRATION FOR V2 STATS ---
            // This is a placeholder for future migrations. The changes are too breaking to auto-migrate.
            // Old saves will likely look weird but won't crash.
            if (initialData.playerStats && Object.values(initialData.playerStats).some(s => s && typeof (s as any).value !== 'undefined')) {
                console.warn("Loading an old save format. Display might be incorrect.");
            }
        
            if (!initialData.plotChronicle) initialData.plotChronicle = '';
            if (!Array.isArray(initialData.playerSkills)) initialData.playerSkills = [];
            
            const isOldSave = initialData.npcs.some(npc => npc.sortOrder === undefined);
            if (isOldSave) {
                initialData.npcs.sort((a, b) => a.name.localeCompare(b.name));
                initialData.npcs = initialData.npcs.map((npc, index) => ({
                     ...npc,
                     isProtected: !!npc.isProtected,
                     sortOrder: index,
                }));
            } else {
                initialData.npcs = initialData.npcs.map(npc => ({ ...npc, isProtected: !!npc.isProtected }))
                                                  .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
            }
            
            if (!initialData.playerStatOrder || !Array.isArray(initialData.playerStatOrder)) {
                initialData.playerStatOrder = Object.keys(initialData.playerStats).sort((a, b) => a.localeCompare(b));
            }

            setGameState(initialData);
            const totalTokens = initialData.history.reduce((sum, turn) => sum + (turn.tokenCount || 0), 0);
            setTotalTokenCount(totalTokens);
            setLastTurnTokenCount(initialData.history[initialData.history.length - 1]?.tokenCount || 0);
            setIsLoading(false);
            return;
        }

        const worldState = initialData;
        if (!geminiService) {
            setError("Dịch vụ Gemini chưa được khởi tạo. Vui lòng kiểm tra lại thiết lập.");
            setIsLoading(false);
            return;
        }
        try {
            const { initialTurn, initialPlayerStatUpdates, initialNpcUpdates, initialPlayerSkills, plotChronicle, presentNpcIds: initialPresentNpcs } = await storytellerService.initializeStory(worldState, geminiService);
            const initialPlayerStats = convertStatUpdatesArrayToObject(initialPlayerStatUpdates);
            const initialNpcs = applyNpcUpdates([], initialNpcUpdates);
            
            const initialPlayerStatOrder = Object.keys(initialPlayerStats).sort((a, b) => a.localeCompare(b));
            
            const newState: GameState = {
                history: [initialTurn],
                playerStats: initialPlayerStats,
                playerStatOrder: initialPlayerStatOrder,
                worldContext: worldState,
                npcs: initialNpcs,
                playerSkills: initialPlayerSkills,
                plotChronicle: plotChronicle,
            };
            setGameState(newState);
            GameSaveService.saveAutoSave(newState);
            setPresentNpcIds(initialPresentNpcs);
            const tokenCount = initialTurn.tokenCount || 0;
            setLastTurnTokenCount(tokenCount);
            setTotalTokenCount(tokenCount);
        } catch (e: any) {
            handleApiError(e, "bắt đầu câu chuyện");
        } finally {
            setIsLoading(false);
        }
    }, [initialData, geminiService, gameState]);

    useEffect(() => {
        if (initialData && 'history' in initialData) {
            initializeGame();
        } else {
            setIsLoading(false);
        }
    }, [initialData, initializeGame]);


    const handlePlayerChoice = async (choice: string, isLogicModeOn: boolean, lustModeFlavor: LustModeFlavor | null, npcMindset: NpcMindset, isConscienceModeOn: boolean, isStrictInterpretationOn: boolean, destinyCompassMode: DestinyCompassMode) => {
        if (!gameState || !geminiService) return;
        setIsLoading(true);
        setError(null);
        const { newPlayerStats: processedPlayerStats, newNpcs: processedNpcs } = processEndOfTurnStatChanges(gameState.playerStats, gameState.npcs);
        
        const currentOrder = gameState.playerStatOrder || [];
        const statsToKeepInOrder = new Set(Object.keys(processedPlayerStats));
        const filteredOrder = currentOrder.filter(key => statsToKeepInOrder.has(key));

        try {
            const npcsForAI = presentNpcIds
                ? processedNpcs.filter(npc => presentNpcIds.includes(npc.id))
                : processedNpcs;

            const stateForAI: GameState = { ...gameState, playerStats: processedPlayerStats, npcs: npcsForAI };
            
            const { newTurn, playerStatUpdates, npcUpdates, newlyAcquiredSkill, newPlotChronicle, presentNpcIds: newPresentNpcIds } = await storytellerService.continueStory(stateForAI, choice, geminiService, isLogicModeOn, lustModeFlavor, npcMindset, isConscienceModeOn, isStrictInterpretationOn, destinyCompassMode);
            
            const playerChanges = new Set(playerStatUpdates.map(u => u.name));
            setRecentlyUpdatedPlayerStats(playerChanges);

            const npcChanges = new Map<string, Set<string>>();
            npcUpdates.forEach(update => {
                if ((update.action === 'CREATE' || update.action === 'UPDATE') && update.payload?.stats) {
                    const statKeys = new Set(update.payload.stats.map(s => s.name));
                    if (statKeys.size > 0) {
                        npcChanges.set(update.id, statKeys);
                    }
                }
            });
            setRecentlyUpdatedNpcStats(npcChanges);


            const updatedNpcs = applyNpcUpdates(processedNpcs, npcUpdates);
            const playerStatChanges = convertStatUpdatesArrayToObject(playerStatUpdates);
            
            const tempMergedStats = smartMergeStats(processedPlayerStats, playerStatChanges);
            const finalPlayerStats: CharacterStats = {};
            
            // Delete player stats based on DELETE actions for NPCs (since player stats might be linked)
            const deletedNpcIds = new Set(
                npcUpdates.filter(u => u.action === 'DELETE').map(u => u.id)
            );

            // This is a placeholder for a more robust logic of stat cleanup.
            // For now, we assume player stats aren't directly deleted when an NPC is.
            Object.assign(finalPlayerStats, tempMergedStats);

            const newlyAddedKeys = Object.keys(finalPlayerStats).filter(key => !filteredOrder.includes(key));
            const newPlayerStatOrder = [...filteredOrder, ...newlyAddedKeys];
            
            const newState: GameState = {
                ...gameState,
                history: [...gameState.history, newTurn],
                playerStats: finalPlayerStats,
                playerStatOrder: newPlayerStatOrder,
                npcs: updatedNpcs,
                plotChronicle: newPlotChronicle,
            };

            setGameState(newState);
            GameSaveService.saveAutoSave(newState);
            setPresentNpcIds(newPresentNpcIds);
            
            const tokenCount = newTurn.tokenCount || 0;
            setLastTurnTokenCount(tokenCount);
            setTotalTokenCount(prev => prev + tokenCount);
            if (newlyAcquiredSkill) setSkillToLearn(newlyAcquiredSkill);

        } catch (e: any) {
            handleApiError(e, "tiếp nối câu chuyện");
        } finally {
            setIsLoading(false);
        }
    };
    
    const confirmLearnSkill = (skill: Skill) => {
        // This logic is based on the old stat system and may need revision
        // For now, we just add the skill and don't touch stats.
        if (!gameState) return;
        setGameState(prevState => {
            if (!prevState) return null;
            
            return {
                ...prevState,
                playerSkills: prevState.playerSkills.some(s => s.name === skill.name) 
                    ? prevState.playerSkills 
                    : [...prevState.playerSkills, skill],
            };
        });
        setSkillToLearn(null);
    };
    
    const declineLearnSkill = (skill: Skill) => {
        // This logic is based on the old stat system and may need revision
        // For now, we do nothing to stats.
        setSkillToLearn(null);
    };

    const manuallyAcquireSkill = async (statName: string) => {
        if (!gameState || !geminiService) return;

        setIsLoading(true);
        setError(null);
        
        try {
            const generatedSkill = await storytellerService.generateSkillFromStat(
                statName,
                gameState.worldContext,
                geminiService
            );
            
            setSkillToLearn(generatedSkill);

        } catch (e: any) {
            handleApiError(e, "lĩnh ngộ kỹ năng");
        } finally {
            setIsLoading(false);
        }
    };
    
    const createPowerFromDescription = async (name: string, description: string) => {
        if (!gameState || !geminiService) return;

        setIsLoading(true);
        setError(null);
        
        try {
            const generatedSkill = await storytellerService.generateSkillFromUserInput(
                name,
                description,
                gameState.worldContext,
                geminiService
            );
            
            setSkillToLearn(generatedSkill);

        } catch (e: any) {
            handleApiError(e, "kiến tạo năng lực");
        } finally {
            setIsLoading(false);
        }
    };

    const triggerSaveToFile = () => {
        if (gameState) {
            GameSaveService.saveToFile(gameState);
        }
    };

    const toggleNpcProtection = (npcId: string) => {
        setGameState(prevState => {
            if (!prevState) return null;

            const newNpcs = prevState.npcs.map(npc => {
                if (npc.id === npcId) {
                    return { ...npc, isProtected: !npc.isProtected };
                }
                return npc;
            });

            return { ...prevState, npcs: newNpcs };
        });
    };

    const reorderNpc = useCallback((npcId: string, direction: 'up' | 'down') => {
        setGameState(prevState => {
            if (!prevState) return null;

            const npcs = [...prevState.npcs];
            const index = npcs.findIndex(n => n.id === npcId);

            if (index === -1) return prevState;

            if (direction === 'up' && index > 0) {
                [npcs[index], npcs[index - 1]] = [npcs[index - 1], npcs[index]];
            } else if (direction === 'down' && index < npcs.length - 1) {
                [npcs[index], npcs[index + 1]] = [npcs[index + 1], npcs[index]];
            } else {
                return prevState;
            }

            const updatedNpcsWithSortOrder = npcs.map((npc, i) => ({
                ...npc,
                sortOrder: i
            }));
            
            return { ...prevState, npcs: updatedNpcsWithSortOrder };
        });
    }, []);
    
    const requestNpcDeletion = (npcId: string) => {
        const npc = gameState?.npcs.find(n => n.id === npcId);
        if (npc) {
            setNpcToDelete(npc);
        }
    };

    const cancelNpcDeletion = () => {
        setNpcToDelete(null);
    };

    const confirmNpcDeletion = () => {
        if (!gameState || !npcToDelete) return;
        
        setGameState(prevState => {
            if (!prevState) return null;
            const newNpcs = prevState.npcs.filter(npc => npc.id !== npcToDelete.id);
            return { ...prevState, npcs: newNpcs };
        });

        setNpcToDelete(null);
    };
    
    const requestSkillDeletion = (skill: Skill) => {
        setSkillToDelete(skill);
    };

    const cancelSkillDeletion = () => {
        setSkillToDelete(null);
    };

    const confirmSkillDeletion = () => {
        if (!gameState || !skillToDelete) return;

        setGameState(prevState => {
            if (!prevState) return null;
            const newSkills = prevState.playerSkills.filter(skill => skill.name !== skillToDelete.name);
            return { ...prevState, playerSkills: newSkills };
        });

        setSkillToDelete(null);
    };
    
    const requestAbilityEdit = (skillName: string, ability: Ability) => {
        setEditingAbility({ skillName, ability });
    };

    const cancelAbilityEdit = () => {
        setEditingAbility(null);
    };

    const confirmAbilityEdit = (originalAbilityName: string, updatedData: { name: string, description: string }) => {
        if (!gameState || !editingAbility) return;

        setGameState(prevState => {
            if (!prevState) return null;

            const newSkills = prevState.playerSkills.map(skill => {
                if (skill.name === editingAbility.skillName) {
                    const newAbilities = skill.abilities.map(ability => {
                        if (ability.name === originalAbilityName) {
                            return { ...ability, name: updatedData.name, description: updatedData.description };
                        }
                        return ability;
                    });
                    return { ...skill, abilities: newAbilities };
                }
                return skill;
            });

            return { ...prevState, playerSkills: newSkills };
        });
        setEditingAbility(null);
    };

    return { gameState, isLoading, error, handlePlayerChoice, initializeGame, lastTurnTokenCount, totalTokenCount, triggerSaveToFile, skillToLearn, confirmLearnSkill, declineLearnSkill, manuallyAcquireSkill, createPowerFromDescription, toggleNpcProtection, reorderNpc, npcToDelete, requestNpcDeletion, confirmNpcDeletion, cancelNpcDeletion, skillToDelete, requestSkillDeletion, confirmSkillDeletion, cancelSkillDeletion, editingAbility, requestAbilityEdit, confirmAbilityEdit, cancelAbilityEdit, recentlyUpdatedPlayerStats, recentlyUpdatedNpcStats };
}