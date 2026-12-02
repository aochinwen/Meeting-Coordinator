'use client';

import { useState, useEffect, useRef, useMemo, useCallback, memo } from 'react';
import { 
  ChevronRight, CheckCircle2, Calendar, Users,
  MessageSquare, FileText, Check, Plus, Pencil, Trash2
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { User } from '@supabase/supabase-js';
import { createClient } from '@/utils/supabase/client';

interface ChecklistClientProps {
  meetingId: string;
  currentUser?: User;
}

interface TaskAssignee {
  id: string;
  name: string;
  initials: string;
}

interface Task {
  id: string;
  description: string;
  assigned_user_id: string | null;
  is_completed: boolean;
  due_days_before: number | null;
  sort_order: number | null;
  created_at: string;
  assignees: TaskAssignee[];
}

type TaskRow = Omit<Task, 'assignees'>;

interface Activity {
  id: string;
  user_id: string | null;
  activity_type: string;
  content: string;
  metadata: Record<string, unknown>;
  created_at: string;
  user?: {
    name: string;
    initials: string;
  };
}

function ChecklistClientComponent({ meetingId, currentUser }: ChecklistClientProps) {
  const supabase = useMemo(() => createClient(), []);
  const [filter, setFilter] = useState<'All' | 'Pending'>('All');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [loading, setLoading] = useState(true);
  const [commentInput, setCommentInput] = useState('');
  const [newTaskInput, setNewTaskInput] = useState('');
  const [newTaskDueDate, setNewTaskDueDate] = useState<string>('');
  const [meetingDate, setMeetingDate] = useState<string | null>(null);
  const [editingTaskId, setEditingTaskId] = useState<string | null>(null);
  const [editingDescription, setEditingDescription] = useState('');
  const [currentPersonId, setCurrentPersonId] = useState<string | null>(null);

  // Resolve current person ID from public.people matching currentUser's email/id
  useEffect(() => {
    async function resolveCurrentPerson() {
      if (!currentUser) return;
      const { data: p } = await supabase
        .from('people')
        .select('id')
        .or(`email.eq.${currentUser.email},id.eq.${currentUser.id}`)
        .limit(1)
        .maybeSingle();
      if (p) {
        setCurrentPersonId(p.id);
      }
    }
    resolveCurrentPerson();
  }, [currentUser, supabase]);

  const profileMapRef = useRef<Map<string, { name: string }>>(new Map());

  const fetchTasksWithMap = useCallback(async (profileMap: Map<string, { name: string }>) => {
    // Server-side order by created_at only; client-side sort below applies
    // sort_order so this works even before migration 008 is applied.
    const { data, error } = await supabase
      .from('meeting_checklist_tasks')
      .select('*')
      .eq('meeting_id', meetingId)
      .order('created_at', { ascending: true });

    if (error) {
      console.error('Error fetching tasks:', error);
      return;
    }

    const rows = (data || []) as TaskRow[];
    const ordered = [...rows].sort((a, b) => {
      const ao = a.sort_order ?? Number.MAX_SAFE_INTEGER;
      const bo = b.sort_order ?? Number.MAX_SAFE_INTEGER;
      if (ao !== bo) return ao - bo;
      return String(a.created_at).localeCompare(String(b.created_at));
    });

    // Fetch multi-assignees from junction table.
    const taskIds = rows.map((t) => t.id);
    const assigneeMap = new Map<string, TaskAssignee[]>();
    if (taskIds.length > 0) {
      const { data: assigneeRows } = await supabase
        .from('meeting_task_assignees')
        .select('task_id, person_id')
        .in('task_id', taskIds);
      for (const row of (assigneeRows || []) as Array<{ task_id: string; person_id: string }>) {
        const profile = profileMap.get(row.person_id);
        if (!profile) continue;
        const initials = profile.name.split(' ').map((n) => n[0]).join('').slice(0, 2).toUpperCase();
        const list = assigneeMap.get(row.task_id) ?? [];
        list.push({ id: row.person_id, name: profile.name, initials });
        assigneeMap.set(row.task_id, list);
      }
    }

    setTasks(ordered.map((task) => ({ ...task, assignees: assigneeMap.get(task.id) ?? [] })));
    setLoading(false);
  }, [supabase, meetingId]);

  const fetchActivitiesWithMap = useCallback(async (profileMap: Map<string, { name: string }>) => {
    const { data, error } = await supabase
      .from('meeting_activities')
      .select('*')
      .eq('meeting_id', meetingId)
      .order('created_at', { ascending: false })
      .limit(20);

    if (error) {
      console.error('Error fetching activities:', error);
      return;
    }

    const activitiesWithUsers = ((data || []) as Activity[]).map((activity) => {
      const profile = activity.user_id ? profileMap.get(activity.user_id) : null;
      return {
        ...activity,
        user: profile ? {
          name: profile.name,
          initials: profile.name.split(' ').map((n: string) => n[0]).join('').slice(0, 2).toUpperCase(),
        } : undefined,
      };
    });

    setActivities(activitiesWithUsers);
  }, [supabase, meetingId]);

  // Convenience wrappers that use the ref
  function fetchTasks() { fetchTasksWithMap(profileMapRef.current); }
  function fetchActivities() { fetchActivitiesWithMap(profileMapRef.current); }

  // Build profile lookup map and fetch data on mount
  useEffect(() => {
    async function init() {
      // Fetch meeting date for due date computation
      const { data: meetingData } = await supabase
        .from('meetings')
        .select('date')
        .eq('id', meetingId)
        .single();
      if (meetingData) setMeetingDate(meetingData.date);

      // Fetch profiles for user name lookups (no FK constraints exist in the DB)
      const { data: allProfiles } = await supabase
        .from('people')
        .select('id, name');
      
      const map = new Map<string, { name: string }>();
      ((allProfiles || []) as Array<{ id: string; name: string }>).forEach((p) => map.set(p.id, { name: p.name }));
      profileMapRef.current = map;

      fetchTasksWithMap(map);
      fetchActivitiesWithMap(map);
    }

    init();
    
    // Subscribe to real-time changes
    const tasksSubscription = supabase
      .channel('meeting_checklist_tasks')
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'meeting_checklist_tasks',
          filter: `meeting_id=eq.${meetingId}`,
        },
        () => {
          fetchTasksWithMap(profileMapRef.current);
        }
      )
      .subscribe();

    const activitiesSubscription = supabase
      .channel('meeting_activities')
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'meeting_activities',
          filter: `meeting_id=eq.${meetingId}`,
        },
        () => {
          fetchActivitiesWithMap(profileMapRef.current);
        }
      )
      .subscribe();

    return () => {
      tasksSubscription.unsubscribe();
      activitiesSubscription.unsubscribe();
    };
  }, [meetingId, supabase, fetchTasksWithMap, fetchActivitiesWithMap]);

  async function toggleTask(taskId: string, currentStatus: boolean) {
    const { error } = await supabase
      .from('meeting_checklist_tasks')
      .update({ is_completed: !currentStatus })
      .eq('id', taskId);

    if (error) {
      console.error('Error updating task:', error);
      return;
    }

    // Log activity
    await supabase.from('meeting_activities').insert({
      meeting_id: meetingId,
      user_id: currentPersonId || currentUser?.id || null,
      activity_type: currentStatus ? 'task_created' : 'task_completed',
      content: currentStatus ? 'marked task as pending' : 'completed a task',
      metadata: { task_id: taskId },
    });

    fetchTasks();
    fetchActivities();
  }

  // Calculate due_days_before from an absolute date
  const calculateDueDaysBefore = (absoluteDateStr: string, meetingDateStr: string): number | null => {
    if (!absoluteDateStr || !meetingDateStr) return null;
    const meetingDate = new Date(meetingDateStr + 'T00:00:00');
    const dueDate = new Date(absoluteDateStr + 'T00:00:00');
    const diffMs = meetingDate.getTime() - dueDate.getTime();
    const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
    return diffDays >= 0 ? diffDays : null;
  };

  // Get absolute due date string for date input (YYYY-MM-DD)
  const getAbsoluteDueDate = (due_days_before: number | null, meetingDateStr: string): string => {
    if (due_days_before === null || !meetingDateStr) return '';
    const d = new Date(meetingDateStr + 'T00:00:00');
    d.setDate(d.getDate() - due_days_before);
    return d.toISOString().split('T')[0];
  };

  async function addTask() {
    if (!newTaskInput.trim()) return;

    const due_days_before = (newTaskDueDate && meetingDate) ? calculateDueDaysBefore(newTaskDueDate, meetingDate) : null;

    const { error } = await supabase
      .from('meeting_checklist_tasks')
      .insert({
        meeting_id: meetingId,
        description: newTaskInput.trim(),
        is_completed: false,
        due_days_before,
      });

    if (error) {
      console.error('Error adding task:', error);
      return;
    }

    // Log activity
    await supabase.from('meeting_activities').insert({
      meeting_id: meetingId,
      user_id: currentPersonId || currentUser?.id || null,
      activity_type: 'task_created',
      content: 'added a new task',
      metadata: {},
    });

    setNewTaskInput('');
    setNewTaskDueDate('');
    fetchTasks();
    fetchActivities();
  }

  async function deleteTask(taskId: string) {
    const { error } = await supabase
      .from('meeting_checklist_tasks')
      .delete()
      .eq('id', taskId);
    if (error) {
      console.error('Error deleting task:', error);
      return;
    }
    await supabase.from('meeting_activities').insert({
      meeting_id: meetingId,
      user_id: currentPersonId || currentUser?.id || null,
      activity_type: 'task_deleted',
      content: 'deleted a task',
      metadata: { task_id: taskId },
    });
    fetchTasks();
    fetchActivities();
  }

  async function saveTaskDescription(taskId: string, description: string) {
    const trimmed = description.trim();
    if (!trimmed) {
      setEditingTaskId(null);
      return;
    }
    const { error } = await supabase
      .from('meeting_checklist_tasks')
      .update({ description: trimmed, updated_at: new Date().toISOString() })
      .eq('id', taskId);
    if (error) {
      console.error('Error updating task description:', error);
      return;
    }
    setEditingTaskId(null);
    setEditingDescription('');
    fetchTasks();
  }

  async function updateTaskDueDate(taskId: string, absoluteDateStr: string) {
    if (!meetingDate) return;
    const due_days_before = absoluteDateStr ? calculateDueDaysBefore(absoluteDateStr, meetingDate) : null;

    const { error } = await supabase
      .from('meeting_checklist_tasks')
      .update({ due_days_before })
      .eq('id', taskId);

    if (error) {
      console.error('Error updating task due date:', error);
      return;
    }

    fetchTasks();
  }

  async function postActivity() {
    if (!commentInput.trim()) return;

    const { error } = await supabase
      .from('meeting_activities')
      .insert({
        meeting_id: meetingId,
        user_id: currentPersonId || currentUser?.id || null,
        activity_type: 'comment_added',
        content: commentInput.trim(),
        metadata: {},
      });

    if (error) {
      console.error('Error posting activity:', error);
      return;
    }

    setCommentInput('');
    fetchActivities();
  }

  // Memoize expensive computations
  const completedCount = useMemo(() => tasks.filter(t => t.is_completed).length, [tasks]);
  const progress = useMemo(() => tasks.length > 0 ? Math.round((completedCount / tasks.length) * 100) : 0, [tasks.length, completedCount]);
  const filteredTasks = useMemo(() => filter === 'All'
    ? tasks
    : tasks.filter(t => !t.is_completed), [tasks, filter]);

  if (loading) {
    return (
      <div className="max-w-7xl mx-auto pb-24 h-full flex flex-col pt-8 space-y-8 pl-8 pr-8">
        <div className="flex items-center justify-center h-64">
          <div className="animate-spin h-8 w-8 border-4 border-primary border-t-transparent rounded-full"></div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-7xl mx-auto pb-24 h-full flex flex-col pt-8 space-y-8 pl-8 pr-8">
      {/* Header */}
      <div className="flex items-end justify-between shrink-0">
        <div className="flex flex-col gap-2">
          <div className="flex items-center gap-2 text-sm text-text-secondary font-medium">
            <span>Projects</span>
            <ChevronRight className="h-4 w-4 shrink-0" />
            <span>Corporate Reviews</span>
          </div>
          <h1 className="text-4xl font-bold tracking-tight text-text-primary mt-1 font-literata">
            Coordination Checklist
          </h1>
          <p className="text-lg font-medium text-text-secondary mt-1">
            Meeting ID: {meetingId}
          </p>
        </div>

        <div className="flex gap-4">
          <button className="px-6 py-2.5 border border-border bg-board text-primary rounded-full text-base font-bold hover:bg-surface transition-all active:scale-95">
            Export PDF
          </button>
          <button className="px-6 py-2.5 bg-primary text-white rounded-full text-base font-bold shadow-md transition-all active:scale-95 hover:bg-primary/90">
            Share Checklist
          </button>
        </div>
      </div>

      {/* Top Overview Stats */}
      <div className="grid grid-cols-3 gap-6 shrink-0 pt-4">
        {/* Completion */}
        <div className="bg-status-grey-bg border border-border/30 rounded-3xl p-6 flex justify-between items-center h-28.5">
          <div className="flex flex-col">
            <span className="text-sm font-bold text-text-secondary tracking-wide uppercase mb-1">Completion</span>
            <span className="text-3xl font-bold text-primary">{progress}%</span>
          </div>
          <div className="h-16 w-16 rounded-full border-4 border-primary flex items-center justify-center bg-transparent">
            <CheckCircle2 className="h-6 w-6 text-primary" strokeWidth={3} />
          </div>
        </div>

        {/* Due Date */}
        <div className="bg-amber border border-amber-border/30 rounded-3xl p-6 flex justify-between items-center h-28.5">
          <div className="flex flex-col">
            <span className="text-sm font-bold text-text-primary tracking-wide uppercase mb-1">Tasks</span>
            <span className="text-3xl font-bold text-status-amber">{tasks.length}</span>
          </div>
          <div className="h-12 w-12 rounded-2xl bg-white/50 flex items-center justify-center">
            <Calendar className="h-5 w-5 text-status-amber" strokeWidth={2.5} />
          </div>
        </div>

        {/* Collaborators */}
        <div className="bg-mint border border-sage/30 rounded-3xl p-6 flex justify-between items-center h-28.5">
          <div className="flex flex-col">
            <span className="text-sm font-bold text-status-green tracking-wide uppercase mb-2">Completed</span>
            <div className="flex -space-x-2">
              <div className="h-8 w-8 rounded-full border-2 border-white bg-primary flex items-center justify-center text-white text-[10px] font-bold">
                {completedCount}
              </div>
            </div>
          </div>
          <div className="h-16 w-8 flex items-center justify-center">
             <Users className="h-6 w-6 text-status-green opacity-70" />
          </div>
        </div>
      </div>

      {/* Main Grid: Left Checklist, Right Activity & Map */}
      <div className="grid grid-cols-12 gap-8 shrink-0 pb-16">
        
        {/* Left Column - Checklist */}
        <div className="col-span-8 flex flex-col gap-6">
          
          {/* Progress Bar Detail */}
          <div className="bg-surface rounded-3xl p-6 flex flex-col gap-4">
            <div className="flex justify-between items-center">
              <h3 className="text-xl font-bold text-text-primary font-literata">
                Preparation Tasks
              </h3>
              <span className="text-sm font-medium text-text-secondary">
                {completedCount} of {tasks.length} completed
              </span>
            </div>
            <div className="h-3 w-full bg-cream rounded-full overflow-hidden">
              <div 
                className="h-full bg-primary rounded-full transition-all duration-300"
                style={{ width: `${progress}%` }}
              ></div>
            </div>
          </div>

          {/* Action Items List */}
          <div className="bg-white border border-border/20 rounded-3xl shadow-sm overflow-hidden flex flex-col">
            
            {/* Header Tabs */}
            <div className="px-6 py-4 border-b border-border/20 flex justify-between items-center bg-white">
              <h3 className="text-lg font-bold text-text-primary font-literata">
                Action Items
              </h3>
              <div className="flex gap-2">
                <button 
                  onClick={() => setFilter('All')}
                  className={cn(
                    "px-3 py-1 text-xs font-bold rounded-full transition-colors",
                    filter === 'All' ? "bg-status-grey-bg text-text-secondary" : "text-text-tertiary hover:bg-status-grey-bg/50"
                  )}
                >
                  All
                </button>
                <button 
                  onClick={() => setFilter('Pending')}
                  className={cn(
                    "px-3 py-1 text-xs font-bold rounded-full transition-colors",
                    filter === 'Pending' ? "bg-status-grey-bg text-text-secondary" : "text-text-tertiary hover:bg-status-grey-bg/50"
                  )}
                >
                  Pending
                </button>
              </div>
            </div>

            {/* List */}
            <div className="flex flex-col relative w-full">
              {filteredTasks.length === 0 ? (
                <div className="p-8 text-center text-text-tertiary">
                  No tasks yet. Add your first task below.
                </div>
              ) : (
                filteredTasks.map((task) => (
                  <div 
                    key={task.id} 
                    className={cn(
                      "p-6 flex gap-4 transition-colors border-b last:border-b-0 border-border/10 relative",
                      task.is_completed ? "bg-white/30" : "bg-transparent"
                    )}
                  >
                    {/* Custom Checkbox */}
                    <div 
                      className="pt-0.5 shrink-0 cursor-pointer"
                      onClick={() => toggleTask(task.id, task.is_completed)}
                    >
                      <div className={cn(
                        "w-6 h-6 rounded-md border-2 flex items-center justify-center transition-all",
                        task.is_completed ? "bg-primary border-primary" : "border-text-tertiary hover:border-primary"
                      )}>
                        {task.is_completed && <Check className="h-4 w-4 text-white" strokeWidth={3} />}
                      </div>
                    </div>

                    {/* Task Content */}
                    <div className="flex flex-col gap-1 w-full">
                      <div className="flex justify-between items-start w-full gap-2">
                        {editingTaskId === task.id ? (
                          <input
                            type="text"
                            value={editingDescription}
                            autoFocus
                            onChange={(e) => setEditingDescription(e.target.value)}
                            onBlur={() => saveTaskDescription(task.id, editingDescription)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') saveTaskDescription(task.id, editingDescription);
                              if (e.key === 'Escape') {
                                setEditingTaskId(null);
                                setEditingDescription('');
                              }
                            }}
                            className="flex-1 text-base font-bold text-text-primary font-literata bg-white border border-primary/30 rounded-xl px-3 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary/20"
                          />
                        ) : (
                          <h4
                            className={cn(
                              "flex-1 text-base font-bold text-text-primary font-literata cursor-text",
                              task.is_completed && "line-through text-text-primary/60"
                            )}
                            onClick={() => {
                              setEditingTaskId(task.id);
                              setEditingDescription(task.description);
                            }}
                          >
                            {task.description}
                          </h4>
                        )}
                        <div className="flex items-center gap-1 shrink-0">
                          <span className={cn(
                            "px-2 py-0.5 rounded-lg text-[10px] font-bold uppercase tracking-wide",
                            task.is_completed ? "bg-warm text-text-primary" : "bg-coral-bg text-coral-text"
                          )}>
                            {task.is_completed ? 'Done' : 'Pending'}
                          </span>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingTaskId(task.id);
                              setEditingDescription(task.description);
                            }}
                            className="p-1 rounded hover:bg-board text-text-tertiary hover:text-text-secondary transition-colors"
                            aria-label="Edit task"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              if (confirm('Delete this task?')) deleteTask(task.id);
                            }}
                            className="p-1 rounded hover:bg-coral-bg text-text-tertiary hover:text-coral-text transition-colors"
                            aria-label="Delete task"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {meetingDate && (() => {
                        const absoluteDueDate = getAbsoluteDueDate(task.due_days_before ?? null, meetingDate);
                        const d = absoluteDueDate ? new Date(absoluteDueDate + 'T00:00:00') : null;
                        const today = new Date();
                        today.setHours(0, 0, 0, 0);
                        const isOverdue = d && d.getTime() < today.getTime() && !task.is_completed;
                        const isToday = d && d.getTime() === today.getTime() && !task.is_completed;
                        const label = d ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : null;
                        return (
                          <div className={cn(
                            "flex items-center gap-2 mt-1",
                            task.is_completed ? "opacity-40" : ""
                          )}>
                            <Calendar className={cn(
                              "h-3 w-3 shrink-0",
                              isOverdue ? "text-coral-text" : isToday ? "text-status-amber" : "text-text-tertiary"
                            )} />
                            {label && (
                              <>
                                <span className={cn(
                                  "text-[11px] font-medium",
                                  isOverdue ? "text-coral-text" : isToday ? "text-status-amber" : "text-text-tertiary"
                                )}>
                                  Due {label}{isOverdue ? ' · Overdue' : isToday ? ' · Today' : ''}
                                </span>
                                <span className="text-[10px] text-text-tertiary">·</span>
                              </>
                            )}
                            <input
                              type="date"
                              value={absoluteDueDate}
                              onChange={(e) => updateTaskDueDate(task.id, e.target.value)}
                              className="text-[11px] bg-transparent border-none focus:outline-none text-text-tertiary hover:text-text-secondary cursor-pointer p-0"
                              title="Click to change due date"
                            />
                          </div>
                        );
                      })()}

                      {task.assignees.length > 0 && (
                        <div className="flex items-center gap-2 mt-2 flex-wrap">
                          <div className="flex -space-x-1">
                            {task.assignees.slice(0, 4).map((a) => (
                              <span
                                key={a.id}
                                title={a.name}
                                className="inline-flex items-center justify-center w-5 h-5 rounded-full text-[10px] font-bold shadow-sm bg-mint text-status-green border border-white"
                              >
                                {a.initials}
                              </span>
                            ))}
                            {task.assignees.length > 4 && (
                              <span className="inline-flex items-center justify-center w-5 h-5 rounded-full text-[9px] font-bold bg-cream text-text-primary border border-white">
                                +{task.assignees.length - 4}
                              </span>
                            )}
                          </div>
                          <span className="text-xs text-text-secondary truncate">
                            {task.assignees.map((a) => a.name).join(', ')}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Add Task Input */}
            <div className="p-4 bg-status-grey-bg/20 border-t border-border/20">
              <div className="flex flex-col gap-2">
                <div className="bg-white border border-border/50 rounded-full flex items-center gap-3 px-4 py-2 w-full">
                  <Plus className="h-4 w-4 text-text-tertiary shrink-0" />
                  <input
                    type="text"
                    placeholder="Add a new action item..."
                    className="flex-1 bg-transparent border-none focus:outline-none text-sm font-normal text-text-secondary placeholder:text-text-tertiary"
                    value={newTaskInput}
                    onChange={(e) => setNewTaskInput(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && addTask()}
                  />
                  <button
                    onClick={addTask}
                    disabled={!newTaskInput.trim()}
                    className="px-3 py-1 font-bold text-xs text-primary transition-all hover:bg-primary/10 rounded-full disabled:opacity-50"
                  >
                    SAVE
                  </button>
                </div>
                <div className="flex items-center gap-2 px-2">
                  <Calendar className="h-3.5 w-3.5 text-text-tertiary" />
                  <span className="text-xs text-text-tertiary">Due date:</span>
                  <input
                    type="date"
                    value={newTaskDueDate}
                    onChange={(e) => setNewTaskDueDate(e.target.value)}
                    className="text-xs bg-transparent border-none focus:outline-none text-text-secondary cursor-pointer"
                    title="Select due date (will be stored as days before meeting)"
                  />
                  {newTaskDueDate && meetingDate && (
                    <span className="text-xs text-text-tertiary">
                      ({calculateDueDaysBefore(newTaskDueDate, meetingDate)} days before)
                    </span>
                  )}
                </div>
              </div>
            </div>

          </div>
        </div>

        {/* Right Column - Streams & Map */}
        <div className="col-span-4 flex flex-col gap-6">
          
          {/* Post and Activity Stream Container */}
          <div className="bg-white border border-border/20 rounded-3xl shadow-sm p-6 flex flex-col gap-6">
            
            {/* Input Block */}
            <div className="flex flex-col gap-2 relative z-10 p-1">
              <div className="bg-status-grey-bg border border-border/20 rounded-2xl p-1.25">
                 <textarea 
                   value={commentInput}
                   onChange={(e) => setCommentInput(e.target.value)}
                   placeholder="Post to the activity stream"
                   className="w-full bg-transparent border-none p-3 resize-none outline-none text-sm text-text-secondary min-h-12.5"
                 />
              </div>
              <div className="flex justify-between items-center px-1 mt-1 gap-2">
                <button 
                  onClick={() => setCommentInput('')}
                  className="flex-1 py-2 text-sm font-bold text-coral-text border border-primary/20 rounded-2xl hover:bg-coral-text/5 transition-colors"
                >
                  Cancel
                </button>
                <button 
                  onClick={postActivity}
                  disabled={!commentInput.trim()}
                  className="flex-1 py-2 text-sm font-bold text-primary border border-primary/20 rounded-2xl hover:bg-primary/5 transition-colors disabled:opacity-50"
                >
                  Post
                </button>
              </div>
            </div>

            {/* Header */}
            <div className="flex items-center gap-2 mt-2">
              <MessageSquare className="h-4 w-4 text-text-primary uppercase" strokeWidth={2.5}/>
              <h3 className="text-lg font-bold text-text-primary font-literata">
                Activity Stream
              </h3>
            </div>
            
            {/* Thread */}
            <div className="flex flex-col gap-8 relative pb-2 pt-1 pl-1">
              {/* Vertical line connecting threads */}
              <div className="absolute left-4.25 top-6 bottom-4 w-0.5 bg-border/20"></div>

              {activities.length === 0 ? (
                <div className="text-sm text-text-tertiary">No activities yet.</div>
              ) : (
                activities.map((activity) => (
                  <div key={activity.id} className="flex gap-4 relative">
                    {/* Avatar / Icon Badge */}
                    <div className="relative shrink-0 z-10 w-9 -ml-1 h-9 rounded-full bg-white border-2 border-white flex items-center justify-center p-0.5 shadow-sm">
                      {activity.user ? (
                        <div className="w-full h-full bg-mint rounded-full flex items-center justify-center text-xs font-bold text-status-green">
                          {activity.user.initials}
                        </div>
                      ) : (
                        <div className="w-full h-full bg-sage rounded-full flex items-center justify-center text-white">
                          <FileText className="h-3 w-3" strokeWidth={3} />
                        </div>
                      )}
                    </div>
                    
                    <div className="flex flex-col w-full -mt-0.5 text-sm">
                      <p className="text-text-primary leading-snug">
                        {activity.user ? (
                          <span className="font-bold">{activity.user.name}</span>
                        ) : (
                          <span className="font-bold">System</span>
                        )}{' '}
                        <span className="font-normal">{activity.content}</span>
                      </p>
                      <span className="text-[10px] font-bold uppercase text-text-tertiary mt-1">
                        {new Date(activity.created_at).toLocaleString()}
                      </span>
                    </div>
                  </div>
                ))
              )}
            </div>

            <button className="w-full py-2.5 text-sm font-bold text-primary border border-primary/20 rounded-2xl hover:bg-surface transition-colors mt-2">
              View Full History
            </button>
          </div>

          {/* Location Map Card */}
          <div className="bg-white border border-border/20 rounded-3xl overflow-hidden shadow-sm flex flex-col relative h-55">
             {/* Map Image Base */}
             <div className="h-32 w-full bg-taupe relative overflow-hidden">
                <div className="absolute inset-0 bg-[url('data:image/svg+xml;utf8,<svg width=\'400\' height=\'200\' viewBox=\'0 0 400 200\' fill=\'none\' xmlns=\'http://www.w3.org/2000/svg\'><rect width=\'400\' height=\'200\' fill=\'%23E5E7EB\'/><path d=\'M0 50L400 150M0 100L400 200M0 150L400 250\' stroke=\'%23D1D5DB\' stroke-width=\'4\'/><path d=\'M100 0L200 200M200 0L300 200M300 0L400 200\' stroke=\'%23D1D5DB\' stroke-width=\'4\'/></svg>')] bg-cover bg-center mix-blend-multiply opacity-50"></div>
                
                {/* Pin Placeholder */}
                <div className="absolute inset-x-0 bottom-4 flex justify-center">
                   <div className="w-10 h-14 bg-white/30 backdrop-blur-sm shadow flex items-center justify-center rounded-t-full rounded-b-sm relative -bottom-2 z-10 border border-white/50">
                      <div className="w-6 h-6 rounded-full bg-white/80 shadow-inner flex items-center justify-center">
                         <div className="w-2 h-2 rounded-full bg-primary/40"></div>
                      </div>
                   </div>
                </div>
             </div>
             
             <div className="p-6 flex flex-col gap-1 z-20 bg-white relative">
               <h4 className="text-sm font-bold text-text-primary font-literata">
                 Meeting Venue
               </h4>
               <p className="text-xs font-normal text-text-secondary">
                 See meeting details for venue
               </p>
             </div>
          </div>
        </div>

      </div>
    </div>
  );
}

// Export memoized version to prevent unnecessary re-renders
export const ChecklistClient = memo(ChecklistClientComponent);
