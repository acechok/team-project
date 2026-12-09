"""
数据模型 v3.0 - 支持未保专项行动场景的人物画像 + 违法线索分析报告
"""
from pydantic import BaseModel, Field
from typing import Optional, Any
from enum import Enum
from datetime import datetime


class TaskStatus(str, Enum):
    PENDING = "pending"
    PARSING = "parsing"
    ANALYZING = "analyzing"
    COMPLETED = "completed"
    FAILED = "failed"
    STOPPED = "stopped"


class AnalysisPhase(str, Enum):
    PARSING = "parsing"
    PLANNING = "planning"
    ANALYZING = "analyzing"
    PROFILING = "profiling"
    STATISTICAL = "statistical"
    PATTERN = "pattern"
    REPORTING = "reporting"


class AnalysisStep(BaseModel):
    phase: AnalysisPhase
    status: str = "pending"
    message: str = ""
    start_time: Optional[datetime] = None
    end_time: Optional[datetime] = None


class TaskInfo(BaseModel):
    task_id: str
    filename: str
    file_size: int
    file_count: int = 1
    user_id: Optional[int] = None
    status: TaskStatus = TaskStatus.PENDING
    steps: list[AnalysisStep] = []
    created_at: datetime = Field(default_factory=datetime.now)
    completed_at: Optional[datetime] = None
    error_msg: str = ""


class ColumnInfo(BaseModel):
    index: int
    name: str
    dtype: str
    non_null_count: int = 0
    null_count: int = 0
    unique_count: int = 0
    sample_values: list[str] = []
    min_value: Optional[Any] = None
    max_value: Optional[Any] = None
    mean_value: Optional[float] = None
    std_value: Optional[float] = None


class FileAnalysisResult(BaseModel):
    """单个文件的分析结果"""
    filename: str
    total_rows: int
    total_columns: int
    file_size_mb: float
    columns: list[ColumnInfo] = []
    data_quality_score: float = 0.0
    issues: list[str] = []
    summary: str = ""


class InvestigationDimension(BaseModel):
    """单个调查维度的分析结果"""
    dimension: str           # 维度名称，如"无证驾驶"
    risk_level: str = "无"   # 风险等级：高/中/低/无
    keyword_hits: list[str] = []  # 命中的关键词
    hit_count: int = 0
    relevant_records: list[str] = []  # 相关记录摘要（前5条）
    analysis: str = ""       # 该维度的分析结论


class PersonProfile(BaseModel):
    """人物画像"""
    data_overview: str = ""           # 数据概览
    communication_pattern: str = ""   # 通讯特征
    social_circle_size: int = 0       # 社交圈规模
    active_period: str = ""           # 活跃时段
    device_info: str = ""             # 设备信息
    app_usage: str = ""               # 应用使用特征
    behavior_summary: str = ""        # 行为特征总结


class InvestigationReport(BaseModel):
    """未保专项行动 - 综合调查报告"""
    task_id: str
    archive_name: str = ""
    
    # 数据统计
    total_files: int = 1
    total_rows: int = 0
    total_columns: int = 0
    total_file_size_mb: float = 0.0
    file_results: list[FileAnalysisResult] = []
    
    # 调查维度分析
    investigation_dimensions: list[InvestigationDimension] = []
    
    # 人物画像
    person_profile: Optional[PersonProfile] = None
    
    # 综合评估
    risk_assessment: str = ""        # 综合风险评估
    overall_summary: str = ""        # 总体摘要
    key_findings: list[str] = []     # 关键发现
    recommendations: list[str] = []  # 建议
    
    # 向后兼容
    summary: str = ""
    data_quality_score: float = 0.0
    issues: list[str] = []
    markdown_report: str = ""  # 大模型直接输出的 markdown 报告

    # 结构化线索（含 record_ids 绑定，供"点击线索跳转原文"）
    structured_findings: list[dict] = []

    generated_at: datetime = Field(default_factory=datetime.now)


# 向后兼容别名
AnalysisReport = InvestigationReport
